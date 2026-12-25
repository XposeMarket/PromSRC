// Fabric canvas stage, zoom and object syncing.
import { escHtml } from '../../../utils.js';
import { clamp } from '../shared.js';
import {
  creativeMediaSourceUrl, creativeSceneDoc, creativeSelectedId, creativeTimelineMs, isCreativePlaybackActive,
  isStructuredCreativeMode, pauseCreativePlayback, setCreativeSceneDoc, setCreativeSelection,
  syncCreativeHtmlMotionTimelinePosition,
} from './scene-state.js';
import { executeSceneGraphOps } from './scene-graph.js';
import { normalizeCreativeMode } from './mode.js';
import { syncHyperframesControllers } from './hyperframes.js';
import { persistActiveChat } from '../session/session-switch.js';
import { canvasFullscreenMode } from '../canvas/panel-layout.js';
import { creativeHtmlMotionClip, getCreativeHtmlMotionPreviewUrl, normalizeCreativeHtmlMotionClip } from './html-motion-clips.js';
import {
  applyCreativeGeometryPatch, applyCreativeTimelineScalarPatch, bindCreativeStageInteractions, findCreativeElementInDoc,
  getRenderedCreativeElement,
} from './stage-gestures.js';
import { setupCreativeHtmlMotionPreviewSelection } from './html-motion-editor.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';
import { getCreativeElementVisualStateStudioV3, renderCreativeStageElementStudioV3 } from './studio-view.js';

export const CREATIVE_STAGE_MIN_SIZE = 24;
export const CREATIVE_STAGE_ZOOM_MIN = 0.1;
const CREATIVE_STAGE_ZOOM_MAX = 2.5;
const CREATIVE_STAGE_ZOOM_STEP = 0.1;
export let creativeStageZoom = 1;
export let creativeStageZoomMode = 'auto';
export let creativeStageLastMode = null;
let creativeStageResizeObserver = null;
let creativeStageObservedScroll = null;
let creativeStageViewportSignature = '';
let creativeStageViewportRaf = 0;
export let creativeFabricBridge = null;
let creativeFabricRenderToken = 0;
export let creativeFabricLastRenderPromise = Promise.resolve(null);
const creativeFabricIconMarkupCache = new Map();

function getCreativeFabricApi() {
  const api = window.fabric;
  return api && typeof api.Canvas === 'function' ? api : null;
}

export function isCreativeFabricRendererAvailable(mode = window.currentCreativeMode) {
  const normalizedMode = normalizeCreativeMode(mode);
  const hasLiveVideoLayer = Array.isArray(creativeSceneDoc?.elements) && creativeSceneDoc.elements.some((element) => element?.type === 'video');
  return !!normalizedMode && normalizedMode !== 'design' && !hasLiveVideoLayer && !!getCreativeFabricApi();
}

export function disposeCreativeFabricBridge() {
  if (!creativeFabricBridge?.canvas) {
    creativeFabricBridge = null;
    creativeFabricLastRenderPromise = Promise.resolve(null);
    return;
  }
  try {
    creativeFabricBridge.mutingEvents = true;
    creativeFabricBridge.canvas.dispose();
  } catch {}
  creativeFabricBridge = null;
  creativeFabricLastRenderPromise = Promise.resolve(null);
}

function ensureCreativeFabricBridge(stage, mode) {
  const api = getCreativeFabricApi();
  if (!api || !stage || normalizeCreativeMode(mode) === 'design') return null;
  if (creativeFabricBridge?.stageEl && creativeFabricBridge.stageEl !== stage) disposeCreativeFabricBridge();
  if (creativeFabricBridge?.canvas) return creativeFabricBridge;
  stage.innerHTML = '<canvas data-creative-fabric-surface="true"></canvas>';
  const canvasEl = stage.querySelector('canvas[data-creative-fabric-surface="true"]');
  if (!(canvasEl instanceof HTMLCanvasElement)) return null;
  const canvas = new api.Canvas(canvasEl, {
    width: Math.max(1, Number(creativeSceneDoc?.width) || 1),
    height: Math.max(1, Number(creativeSceneDoc?.height) || 1),
    backgroundColor: creativeSceneDoc?.background || '#ffffff',
    selection: false,
    preserveObjectStacking: true,
    enableRetinaScaling: true,
    stopContextMenu: true,
    fireRightClick: true,
    renderOnAddRemove: false,
  });
  creativeFabricBridge = {
    api,
    stageEl: stage,
    canvas,
    mode: normalizeCreativeMode(mode),
    renderToken: 0,
    mutingEvents: false,
  };
  canvas.on('selection:created', handleCreativeFabricSelectionEvent);
  canvas.on('selection:updated', handleCreativeFabricSelectionEvent);
  canvas.on('selection:cleared', handleCreativeFabricSelectionClear);
  canvas.on('object:modified', (event) => {
    if (creativeFabricBridge?.mutingEvents) return;
    commitCreativeFabricObjectChange(event?.target);
  });
  canvas.on('mouse:down', (event) => {
    if (normalizeCreativeMode(window.currentCreativeMode) === 'video' && event?.target && isCreativePlaybackActive()) {
      pauseCreativePlayback();
    }
    if (!event?.target) {
      const hadSelection = !!creativeSelectedId;
      setCreativeSelection(null, { render: false, persist: false });
      if (hadSelection) {
        renderCreativeWorkspace({ skipStageRender: true });
        persistActiveChat();
      } else {
        creativeFabricBridge?.canvas?.requestRenderAll?.();
      }
    }
  });
  return creativeFabricBridge;
}

function handleCreativeFabricSelectionEvent(event) {
  if (!creativeFabricBridge?.canvas || creativeFabricBridge.mutingEvents) return;
  const target = event?.selected?.[0] || event?.target || creativeFabricBridge.canvas.getActiveObject();
  const elementId = String(target?.creativeElementId || '').trim() || null;
  if (creativeSelectedId === elementId) return;
  setCreativeSelection(elementId, { render: false, persist: false, syncFabric: false });
  renderCreativeWorkspace({ skipStageRender: true });
  persistActiveChat();
}

function handleCreativeFabricSelectionClear() {
  if (!creativeFabricBridge?.canvas || creativeFabricBridge.mutingEvents || !creativeSelectedId) return;
  setCreativeSelection(null, { render: false, persist: false, syncFabric: false });
  renderCreativeWorkspace({ skipStageRender: true });
  persistActiveChat();
}

export function syncCreativeFabricSelectionFromState(options = {}) {
  if (!creativeFabricBridge?.canvas) return;
  const canvas = creativeFabricBridge.canvas;
  const targetObject = creativeSelectedId
    ? canvas.getObjects().find((candidate) => candidate?.creativeElementId === creativeSelectedId)
    : null;
  creativeFabricBridge.mutingEvents = true;
  try {
    if (targetObject) canvas.setActiveObject(targetObject);
    else canvas.discardActiveObject();
    if (options.render !== false) canvas.requestRenderAll();
  } finally {
    creativeFabricBridge.mutingEvents = false;
  }
}

function getCreativeFabricObjectBounds(target) {
  const width = Math.max(
    CREATIVE_STAGE_MIN_SIZE,
    Math.round(typeof target?.getScaledWidth === 'function'
      ? target.getScaledWidth()
      : (Number(target?.width) || 0) * (Number(target?.scaleX) || 1))
  );
  const height = Math.max(
    CREATIVE_STAGE_MIN_SIZE,
    Math.round(typeof target?.getScaledHeight === 'function'
      ? target.getScaledHeight()
      : (Number(target?.height) || 0) * (Number(target?.scaleY) || 1))
  );
  return {
    x: Math.round(Number(target?.left) || 0),
    y: Math.round(Number(target?.top) || 0),
    width,
    height,
  };
}

function commitCreativeFabricObjectChange(target) {
  const elementId = String(target?.creativeElementId || '').trim();
  if (!elementId) return;
  const sourceElement = findCreativeElementInDoc(creativeSceneDoc, elementId);
  if (!sourceElement) return;
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  const nextRect = getCreativeFabricObjectBounds(target);
  let nextDoc = applyCreativeGeometryPatch(elementId, nextRect, {
    mode,
    atMs: creativeTimelineMs,
    resizeMode: 'resize',
    doc: creativeSceneDoc,
  });
  if (!nextDoc) return;
  const nextRotation = Math.round((Number(target?.angle) || 0) * 100) / 100;
  const nextOpacity = clamp(Number.isFinite(Number(target?.opacity)) ? Number(target.opacity) : 1, 0, 1);
  if (mode === 'video') {
    nextDoc = applyCreativeTimelineScalarPatch(elementId, 'rotation', nextRotation, { mode, atMs: creativeTimelineMs, doc: nextDoc });
    nextDoc = applyCreativeTimelineScalarPatch(elementId, 'opacity', nextOpacity, { mode, atMs: creativeTimelineMs, doc: nextDoc });
  } else {
    nextDoc = executeSceneGraphOps(nextDoc, [{ op: 'set', id: elementId, patch: { rotation: nextRotation, opacity: nextOpacity } }]);
  }
  setCreativeSelection(elementId, { render: false, persist: false, syncFabric: false });
  setCreativeSceneDoc(nextDoc, { recordHistory: true });
}

function createCreativeFabricBaseOptions(baseElement, element) {
  const isLocked = baseElement?.locked === true;
  return {
    left: Number(element?.x) || 0,
    top: Number(element?.y) || 0,
    angle: Number(element?.rotation) || 0,
    opacity: Number.isFinite(Number(element?.opacity)) ? Number(element.opacity) : 1,
    visible: baseElement?.visible !== false,
    evented: baseElement?.visible !== false,
    selectable: baseElement?.visible !== false,
    hasControls: !isLocked && baseElement?.visible !== false,
    lockMovementX: isLocked,
    lockMovementY: isLocked,
    lockScalingX: isLocked,
    lockScalingY: isLocked,
    lockRotation: isLocked,
    originX: 'left',
    originY: 'top',
    transparentCorners: false,
    cornerStyle: 'circle',
    cornerColor: '#d6b75e',
    cornerStrokeColor: '#ffffff',
    borderColor: '#f0d98b',
    padding: 2,
    objectCaching: false,
  };
}

function applyCreativeFabricObjectMeta(object, baseElement, element) {
  if (!object) return object;
  object.creativeElementId = baseElement.id;
  object.creativeElementType = baseElement.type;
  object.hoverCursor = baseElement.locked === true ? 'not-allowed' : 'move';
  object.moveCursor = baseElement.locked === true ? 'not-allowed' : 'move';
  object.set(createCreativeFabricBaseOptions(baseElement, element));
  const blendMode = String(baseElement?.meta?.blendMode || 'normal').trim().toLowerCase();
  if (blendMode && blendMode !== 'normal') object.globalCompositeOperation = blendMode;
  const effectStack = Array.isArray(baseElement?.meta?.effectStack) ? baseElement.meta.effectStack : [];
  const dropShadow = effectStack.find((effect) => String(effect?.type || '').toLowerCase() === 'drop-shadow' && effect.enabled !== false);
  if (dropShadow) {
    const params = dropShadow.params || {};
    object.set('shadow', {
      color: String(params.color || 'rgba(0,0,0,.28)'),
      blur: Math.max(0, Number(params.radius) || 28),
      offsetX: Number(params.x) || 0,
      offsetY: Number(params.y) || 14,
    });
  }
  return object;
}

function getCreativePolygonPoints(width, height, sides = 6) {
  const count = Math.max(5, Math.min(8, Number(sides) || 6));
  const points = [];
  const radiusX = width / 2;
  const radiusY = height / 2;
  for (let index = 0; index < count; index += 1) {
    const angle = (-Math.PI / 2) + ((Math.PI * 2 * index) / count);
    points.push({
      x: radiusX + (Math.cos(angle) * radiusX),
      y: radiusY + (Math.sin(angle) * radiusY),
    });
  }
  return points;
}

function createCreativeFabricTextObject(api, baseElement, element, visualState) {
  const text = new api.Textbox(visualState?.textContent || baseElement?.meta?.content || 'Text', {
    width: Math.max(12, Number(element?.width) || 12),
    fontSize: Number(baseElement?.meta?.fontSize) || 24,
    fontWeight: String(baseElement?.meta?.fontWeight || 700),
    fontFamily: baseElement?.meta?.fontFamily || 'Manrope',
    fontStyle: baseElement?.meta?.fontStyle || 'normal',
    lineHeight: Number(baseElement?.meta?.lineHeight) || 1.2,
    textAlign: baseElement?.meta?.textAlign || 'left',
    fill: baseElement?.meta?.color || '#111827',
    charSpacing: Math.round((Number(baseElement?.meta?.letterSpacing) || 0) * 60),
    editable: false,
    splitByGrapheme: true,
  });
  if (visualState?.filter && String(visualState.filter).startsWith('blur(')) {
    const blurPx = Number(String(visualState.filter).match(/blur\(([\d.]+)/)?.[1] || 0);
    if (blurPx > 0.05) {
      text.set('shadow', {
        color: `rgba(17,24,39,${Math.min(0.65, 0.12 + (blurPx / 24))})`,
        blur: blurPx,
        offsetX: 0,
        offsetY: 0,
      });
    }
  }
  return applyCreativeFabricObjectMeta(text, baseElement, element);
}

function createCreativeFabricShapeObject(api, baseElement, element) {
  const shape = String(baseElement?.meta?.shape || 'rect').trim().toLowerCase();
  const fill = baseElement?.meta?.fill || '#111827';
  const stroke = baseElement?.meta?.stroke || 'transparent';
  const strokeWidth = Math.max(0, Number(baseElement?.meta?.strokeWidth) || 0);
  const width = Math.max(2, Number(element?.width) || 2);
  const height = Math.max(2, Number(element?.height) || 2);
  let object = null;
  if (shape === 'circle') {
    object = new api.Ellipse({ rx: width / 2, ry: height / 2, fill, stroke, strokeWidth });
  } else if (shape === 'triangle') {
    object = new api.Triangle({ width, height, fill, stroke, strokeWidth });
  } else if (shape === 'polygon') {
    object = new api.Polygon(getCreativePolygonPoints(width, height, baseElement?.meta?.sides), {
      fill,
      stroke,
      strokeWidth,
      left: 0,
      top: 0,
    });
  } else if (shape === 'line') {
    object = new api.Rect({
      width,
      height: Math.max(2, height),
      rx: 999,
      ry: 999,
      fill: stroke === 'transparent' ? fill : stroke,
      stroke: 'transparent',
      strokeWidth: 0,
    });
  } else if (shape === 'arrow') {
    const headWidth = Math.max(14, Math.min(width * 0.28, 42));
    const midY = height / 2;
    const shaftHalf = Math.max(3, height * 0.2);
    object = new api.Polygon([
      { x: 0, y: midY - shaftHalf },
      { x: width - headWidth, y: midY - shaftHalf },
      { x: width - headWidth, y: 0 },
      { x: width, y: midY },
      { x: width - headWidth, y: height },
      { x: width - headWidth, y: midY + shaftHalf },
      { x: 0, y: midY + shaftHalf },
    ], {
      fill: stroke === 'transparent' ? fill : stroke,
      stroke: 'transparent',
      strokeWidth: 0,
      left: 0,
      top: 0,
    });
  } else {
    const radius = Math.max(0, Number(baseElement?.meta?.radius) || 0);
    object = new api.Rect({ width, height, rx: radius, ry: radius, fill, stroke, strokeWidth });
  }
  return applyCreativeFabricObjectMeta(object, baseElement, element);
}

function createCreativeFabricPlaceholderImageObject(api, baseElement, element, label = 'Image') {
  const width = Math.max(24, Number(element?.width) || 24);
  const height = Math.max(24, Number(element?.height) || 24);
  const radius = Math.max(0, Number(baseElement?.meta?.radius) || 18);
  const group = new api.Group([
    new api.Rect({
      left: 0,
      top: 0,
      width,
      height,
      rx: radius,
      ry: radius,
      fill: '#2f2a26',
      stroke: 'rgba(255,255,255,0.16)',
      strokeDashArray: [8, 6],
      strokeWidth: 1,
    }),
    new api.Textbox(label, {
      left: 16,
      top: Math.max(14, (height / 2) - 10),
      width: Math.max(24, width - 32),
      fontSize: 14,
      fontWeight: '700',
      textAlign: 'center',
      fill: '#e7e5e4',
      editable: false,
    }),
  ], {
    width,
    height,
    subTargetCheck: false,
  });
  return applyCreativeFabricObjectMeta(group, baseElement, element);
}

function loadCreativeFabricImage(api, source) {
  return new Promise((resolve, reject) => {
    api.Image.fromURL(source, (image) => {
      if (image) resolve(image);
      else reject(new Error('Could not load creative image source.'));
    }, { crossOrigin: 'anonymous' });
  });
}

async function createCreativeFabricImageObject(api, baseElement, element) {
  const source = String(baseElement?.meta?.source || '').trim();
  if (!source) return createCreativeFabricPlaceholderImageObject(api, baseElement, element, 'Image placeholder');
  try {
    const image = await loadCreativeFabricImage(api, creativeMediaSourceUrl(source));
    const width = Math.max(8, Number(element?.width) || 8);
    const height = Math.max(8, Number(element?.height) || 8);
    image.set({
      scaleX: width / Math.max(1, Number(image.width) || 1),
      scaleY: height / Math.max(1, Number(image.height) || 1),
    });
    return applyCreativeFabricObjectMeta(image, baseElement, element);
  } catch {
    return createCreativeFabricPlaceholderImageObject(api, baseElement, element, 'Image failed');
  }
}

async function createCreativeFabricVideoObject(api, baseElement, element) {
  const source = String(baseElement?.meta?.poster || baseElement?.meta?.source || '').trim();
  if (!source || source === String(baseElement?.meta?.source || '').trim()) {
    return createCreativeFabricPlaceholderImageObject(api, baseElement, element, source ? 'Video clip' : 'Video placeholder');
  }
  return createCreativeFabricImageObject(api, { ...baseElement, type: 'image', meta: { ...(baseElement?.meta || {}), source } }, element);
}

function createCreativeFabricComponentObject(api, baseElement, element) {
  const component = String(baseElement?.meta?.component || 'card').trim().toLowerCase();
  const width = Math.max(24, Number(element?.width) || 24);
  const height = Math.max(24, Number(element?.height) || 24);
  const background = baseElement?.meta?.background || '#111827';
  const textColor = baseElement?.meta?.textColor || '#f8fafc';
  const accent = baseElement?.meta?.accent || '#d6b75e';
  const radius = Math.max(0, Number(baseElement?.meta?.radius) || 18);
  const children = [];
  if (component === 'button') {
    children.push(new api.Rect({ left: 0, top: 0, width, height, rx: radius || 999, ry: radius || 999, fill: background }));
    children.push(new api.Textbox(baseElement?.meta?.label || 'Get Started', {
      left: 18,
      top: Math.max(10, (height / 2) - 10),
      width: Math.max(24, width - 36),
      fontSize: 15,
      fontWeight: '800',
      textAlign: 'center',
      fill: textColor,
      editable: false,
    }));
  } else if (component === 'badge') {
    children.push(new api.Rect({ left: 0, top: 0, width, height, rx: radius || 999, ry: radius || 999, fill: background, stroke: 'rgba(255,255,255,0.14)', strokeWidth: 1 }));
    children.push(new api.Textbox(baseElement?.meta?.label || 'Featured', {
      left: 14,
      top: Math.max(8, (height / 2) - 9),
      width: Math.max(20, width - 28),
      fontSize: 11,
      fontWeight: '800',
      textAlign: 'center',
      fill: textColor,
      editable: false,
    }));
  } else if (component === 'divider') {
    const label = baseElement?.meta?.label || 'Section divider';
    const labelWidth = Math.min(Math.max(84, width * 0.38), width - 32);
    const lineWidth = Math.max(16, (width - labelWidth - 28) / 2);
    children.push(new api.Rect({ left: 0, top: (height / 2) - 1, width: lineWidth, height: 2, fill: accent, opacity: 0.7 }));
    children.push(new api.Rect({ left: width - lineWidth, top: (height / 2) - 1, width: lineWidth, height: 2, fill: accent, opacity: 0.7 }));
    children.push(new api.Textbox(label, {
      left: (width - labelWidth) / 2,
      top: Math.max(4, (height / 2) - 8),
      width: labelWidth,
      fontSize: 10,
      fontWeight: '800',
      textAlign: 'center',
      fill: textColor,
      editable: false,
    }));
  } else if (component === 'stat') {
    children.push(new api.Rect({ left: 0, top: 0, width, height, rx: radius, ry: radius, fill: background, stroke: 'rgba(255,255,255,0.08)', strokeWidth: 1 }));
    children.push(new api.Textbox(baseElement?.meta?.label || 'Conversion', {
      left: 18,
      top: 16,
      width: Math.max(24, width - 36),
      fontSize: 10,
      fontWeight: '800',
      fill: accent,
      editable: false,
    }));
    children.push(new api.Textbox(baseElement?.meta?.value || '24%', {
      left: 18,
      top: Math.max(38, (height / 2) - 10),
      width: Math.max(24, width - 36),
      fontSize: Math.max(26, Math.min(42, height * 0.24)),
      fontWeight: '900',
      fill: textColor,
      editable: false,
    }));
  } else if (component === 'quote') {
    children.push(new api.Rect({ left: 0, top: 0, width, height, rx: radius, ry: radius, fill: background, stroke: 'rgba(255,255,255,0.08)', strokeWidth: 1 }));
    children.push(new api.Textbox(`"${baseElement?.meta?.quote || 'Design the system, then let it move.'}"`, {
      left: 18,
      top: 18,
      width: Math.max(24, width - 36),
      height: Math.max(40, height - 56),
      fontSize: 15,
      fontWeight: '700',
      lineHeight: 1.45,
      fill: textColor,
      editable: false,
    }));
    children.push(new api.Textbox(baseElement?.meta?.author || 'Prometheus', {
      left: 18,
      top: Math.max(18, height - 28),
      width: Math.max(24, width - 36),
      fontSize: 11,
      fontWeight: '800',
      fill: accent,
      editable: false,
    }));
  } else {
    children.push(new api.Rect({ left: 0, top: 0, width, height, rx: radius, ry: radius, fill: background, stroke: 'rgba(255,255,255,0.08)', strokeWidth: 1 }));
    children.push(new api.Rect({ left: 18, top: 18, width: Math.min(42, Math.max(24, width * 0.18)), height: 4, rx: 999, ry: 999, fill: accent }));
    children.push(new api.Textbox(baseElement?.meta?.title || 'Feature card', {
      left: 18,
      top: Math.max(36, height * 0.34),
      width: Math.max(24, width - 36),
      fontSize: 17,
      fontWeight: '800',
      lineHeight: 1.2,
      fill: textColor,
      editable: false,
    }));
    children.push(new api.Textbox(baseElement?.meta?.body || 'Use starter components to block in polished layouts quickly.', {
      left: 18,
      top: Math.max(68, height * 0.48),
      width: Math.max(24, width - 36),
      height: Math.max(38, height - 96),
      fontSize: 12,
      lineHeight: 1.5,
      fill: 'rgba(248,250,252,0.78)',
      editable: false,
    }));
  }
  const group = new api.Group(children, { width, height, subTargetCheck: false });
  return applyCreativeFabricObjectMeta(group, baseElement, element);
}

function buildCreativeFabricIconPlaceholderSvg(iconName, color, size) {
  const label = String(iconName || 'icon').split(':').pop() || 'icon';
  const glyph = label.slice(0, 1).toUpperCase() || 'I';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <rect x="0" y="0" width="${size}" height="${size}" rx="${Math.round(size * 0.24)}" fill="${color}" opacity="0.12"/>
  <circle cx="${size / 2}" cy="${size / 2}" r="${Math.round(size * 0.28)}" fill="${color}" opacity="0.18"/>
  <text x="50%" y="54%" text-anchor="middle" font-family="Manrope, Arial, sans-serif" font-size="${Math.round(size * 0.32)}" font-weight="800" fill="${color}">${escHtml(glyph)}</text>
</svg>`;
}

function loadCreativeFabricSvgGroup(api, svgMarkup) {
  return new Promise((resolve) => {
    api.loadSVGFromString(svgMarkup, (objects, options) => {
      if (!Array.isArray(objects) || !objects.length) {
        resolve(null);
        return;
      }
      resolve(api.util.groupSVGElements(objects, options));
    });
  });
}

async function resolveCreativeFabricIconSvgMarkup(baseElement, element) {
  const iconName = String(baseElement?.meta?.iconName || 'solar:stars-bold-duotone').trim();
  const color = String(baseElement?.meta?.color || '#111827').trim() || '#111827';
  const size = Math.max(24, Math.round(Math.max(Number(element?.width) || 64, Number(element?.height) || 64)));
  const cacheKey = `${iconName}|${color}|${size}`;
  if (creativeFabricIconMarkupCache.has(cacheKey)) return creativeFabricIconMarkupCache.get(cacheKey);
  let svgMarkup = '';
  const iconify = window.Iconify;
  try {
    if (iconify?.loadIcons && typeof iconify.loadIcons === 'function') {
      await new Promise((resolve) => iconify.loadIcons([iconName], () => resolve()));
    }
    if (iconify?.renderSVG && typeof iconify.renderSVG === 'function') {
      const node = iconify.renderSVG(iconName, { width: size, height: size });
      if (node) {
        node.setAttribute('width', String(size));
        node.setAttribute('height', String(size));
        node.setAttribute('color', color);
        svgMarkup = new XMLSerializer().serializeToString(node);
      }
    }
  } catch {}
  if (!svgMarkup) svgMarkup = buildCreativeFabricIconPlaceholderSvg(iconName, color, size);
  creativeFabricIconMarkupCache.set(cacheKey, svgMarkup);
  return svgMarkup;
}

async function createCreativeFabricIconObject(api, baseElement, element) {
  try {
    const svgMarkup = await resolveCreativeFabricIconSvgMarkup(baseElement, element);
    const group = await loadCreativeFabricSvgGroup(api, svgMarkup);
    if (!group) return createCreativeFabricPlaceholderImageObject(api, baseElement, element, 'Icon');
    const targetWidth = Math.max(24, Number(element?.width) || 24);
    const targetHeight = Math.max(24, Number(element?.height) || 24);
    group.set({
      scaleX: targetWidth / Math.max(1, Number(group.width) || 1),
      scaleY: targetHeight / Math.max(1, Number(group.height) || 1),
    });
    return applyCreativeFabricObjectMeta(group, baseElement, element);
  } catch {
    return createCreativeFabricPlaceholderImageObject(api, baseElement, element, 'Icon');
  }
}

async function createCreativeFabricObject(api, baseElement, mode) {
  const element = getRenderedCreativeElement(baseElement, mode);
  const visualState = getCreativeElementVisualStateStudioV3(baseElement, mode);
  if (baseElement?.type === 'text') return createCreativeFabricTextObject(api, baseElement, element, visualState);
  if (baseElement?.type === 'shape') return createCreativeFabricShapeObject(api, baseElement, element);
  if (baseElement?.type === 'image') return createCreativeFabricImageObject(api, baseElement, element);
  if (baseElement?.type === 'video') return createCreativeFabricVideoObject(api, baseElement, element);
  if (baseElement?.type === 'group') return createCreativeFabricComponentObject(api, baseElement, element);
  if (baseElement?.type === 'icon') return createCreativeFabricIconObject(api, baseElement, element);
  return null;
}

function getCreativeVideoLocalTimeSeconds(element, atMs = creativeTimelineMs) {
  const meta = element?.meta || {};
  const clipStart = Math.max(0, Number(meta.timelineStartMs) || 0);
  const trimStart = Math.max(0, Number(meta.trimStartMs) || 0);
  const trimEnd = Math.max(0, Number(meta.trimEndMs) || 0);
  const clipDuration = Number.isFinite(Number(meta.timelineDurationMs))
    ? Math.max(100, Number(meta.timelineDurationMs))
    : Math.max(1000, Number(creativeSceneDoc?.durationMs) || 12000);
  const relative = Math.max(0, Math.min(clipDuration, (Number(atMs) || 0) - clipStart));
  const localMs = trimEnd > trimStart
    ? Math.min(trimEnd, trimStart + relative)
    : trimStart + relative;
  return Math.max(0, localMs / 1000);
}

export function syncCreativeVideoElementsToTimeline(options = {}) {
  const stage = document.getElementById('canvas-creative-stage');
  if (!stage) return Promise.resolve([]);
  const videos = [...stage.querySelectorAll('video[data-creative-video-element]')];
  const waits = videos.map((video) => new Promise((resolve) => {
    const id = String(video.getAttribute('data-creative-video-element') || '');
    const element = findCreativeElementInDoc(creativeSceneDoc, id);
    if (!element) {
      resolve(null);
      return;
    }
    const meta = element.meta || {};
    video.muted = meta.muted !== false;
    video.volume = Math.max(0, Math.min(1, Number(meta.volume) || 0));
    video.loop = meta.loop === true;
    video.playsInline = true;
    video.preload = 'auto';
    const targetTime = getCreativeVideoLocalTimeSeconds(element, options.atMs ?? creativeTimelineMs);
    const done = () => resolve(video);
    const seek = () => {
      if (!Number.isFinite(targetTime)) {
        done();
        return;
      }
      const currentTime = Number(video.currentTime) || 0;
      const shouldForceSeek = options.forceSeek === true || (video.ended && targetTime < Math.max(0, Number(video.duration) || targetTime || 0));
      if (!shouldForceSeek && Math.abs(currentTime - targetTime) < 0.04) {
        done();
        return;
      }
      try { video.pause(); } catch {}
      const timeout = setTimeout(done, 450);
      video.addEventListener('seeked', () => {
        clearTimeout(timeout);
        done();
      }, { once: true });
      try {
        video.currentTime = targetTime;
      } catch {
        clearTimeout(timeout);
        done();
      }
    };
    if (video.readyState >= 1) seek();
    else {
      const timeout = setTimeout(seek, 500);
      video.addEventListener('loadedmetadata', () => {
        clearTimeout(timeout);
        seek();
      }, { once: true });
      video.load?.();
    }
  }));
  return Promise.all(waits);
}

export function drawCreativeVideoLayersOnCanvas(ctx, atMs = creativeTimelineMs) {
  const stage = document.getElementById('canvas-creative-stage');
  if (!stage || !ctx) return;
  const videoElements = [...stage.querySelectorAll('video[data-creative-video-element]')];
  const byId = new Map(videoElements.map((video) => [String(video.getAttribute('data-creative-video-element') || ''), video]));
  (creativeSceneDoc.elements || [])
    .filter((element) => element?.type === 'video' && element.visible !== false)
    .sort((a, b) => (Number(a.zIndex) || 0) - (Number(b.zIndex) || 0))
    .forEach((baseElement) => {
      const video = byId.get(baseElement.id);
      if (!video || video.readyState < 2) return;
      const element = getRenderedCreativeElement(baseElement, normalizeCreativeMode(window.currentCreativeMode));
      const width = Math.max(1, Number(element.width) || 1);
      const height = Math.max(1, Number(element.height) || 1);
      const x = Number(element.x) || 0;
      const y = Number(element.y) || 0;
      const rotation = (Number(element.rotation) || 0) * Math.PI / 180;
      const opacity = Number.isFinite(Number(element.opacity)) ? Number(element.opacity) : 1;
      ctx.save();
      ctx.globalAlpha *= Math.max(0, Math.min(1, opacity));
      ctx.translate(x + width / 2, y + height / 2);
      ctx.rotate(rotation);
      try {
        ctx.drawImage(video, -width / 2, -height / 2, width, height);
      } catch {}
      ctx.restore();
    });
}

function renderCreativeDomStageStudioV3(stage, mode) {
  stage.innerHTML = creativeSceneDoc.elements
    .slice()
    .sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0))
    .map((element) => renderCreativeStageElementStudioV3(element, mode))
    .join('');
  bindCreativeStageInteractions(stage, mode);
  stage.onclick = (event) => {
    if (event.target === stage) setCreativeSelection(null);
  };
  syncHyperframesControllers(stage);
  syncCreativeVideoElementsToTimeline();
}

function renderCreativeHtmlMotionStageStudioV3(stage) {
  const clip = normalizeCreativeHtmlMotionClip(creativeHtmlMotionClip);
  const previewUrl = getCreativeHtmlMotionPreviewUrl(clip);
  if (!stage || !clip || !previewUrl) return false;
  disposeCreativeFabricBridge();
  creativeFabricLastRenderPromise = Promise.resolve(null);
  stage.onmousedown = null;
  stage.onclick = null;
  const background = creativeSceneDoc.background || '#050816';
  const existing = stage.querySelector('#creative-html-motion-frame');
  // Reuse the existing iframe if it's already pointed at this clip — re-rendering
  // (e.g. on pause) would otherwise reset every CSS animation back to 0.
  if (existing && existing.getAttribute('data-clip-url') === previewUrl) {
    existing.style.background = background;
    syncCreativeHtmlMotionTimelinePosition(creativeTimelineMs, { playing: isCreativePlaybackActive() });
    return true;
  }
  stage.innerHTML = `
    <iframe
      class="creative-html-motion-frame"
      id="creative-html-motion-frame"
      title="${escHtml(clip.title || 'HTML motion clip')}"
      src="${escHtml(previewUrl)}"
      data-clip-url="${escHtml(previewUrl)}"
      sandbox="allow-scripts allow-downloads"
      style="display:block;width:100%;height:100%;border:0;background:${escHtml(background)};pointer-events:auto;"
    ></iframe>
  `;
  const frame = stage.querySelector('#creative-html-motion-frame');
  if (frame) {
    const onReady = () => {
      setupCreativeHtmlMotionPreviewSelection(frame);
      syncCreativeHtmlMotionTimelinePosition(creativeTimelineMs, { playing: isCreativePlaybackActive(), forceSeek: true });
    };
    frame.addEventListener('load', onReady, { once: true });
    setTimeout(onReady, 350);
  }
  return true;
}

export function applyCreativeHtmlMotionPlayState(frame, playing) {
  const doc = frame?.contentDocument;
  if (!doc || !doc.documentElement) return;
  let styleEl = doc.getElementById('prometheus-html-motion-playstate-style');
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.id = 'prometheus-html-motion-playstate-style';
    (doc.head || doc.documentElement).appendChild(styleEl);
  }
  styleEl.textContent = playing
    ? ''
    : `*, *::before, *::after { animation-play-state: paused !important; }`;
}

export function syncCreativeHtmlMotionPlayState() {
  const frame = document.getElementById('creative-html-motion-frame');
  if (frame) applyCreativeHtmlMotionPlayState(frame, isCreativePlaybackActive());
}

async function renderCreativeFabricStageStudioV3(stage, mode) {
  const bridge = ensureCreativeFabricBridge(stage, mode);
  if (!bridge?.canvas) {
    renderCreativeDomStageStudioV3(stage, mode);
    return null;
  }
  const token = ++creativeFabricRenderToken;
  bridge.renderToken = token;
  bridge.mode = normalizeCreativeMode(mode);
  const canvas = bridge.canvas;
  bridge.mutingEvents = true;
  try {
    canvas.clear();
    canvas.setDimensions({
      width: Math.max(1, Number(creativeSceneDoc?.width) || 1),
      height: Math.max(1, Number(creativeSceneDoc?.height) || 1),
    });
    canvas.backgroundColor = creativeSceneDoc?.background || '#ffffff';
  } finally {
    bridge.mutingEvents = false;
  }
  const objects = [];
  const sortedElements = creativeSceneDoc.elements.slice().sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  for (const baseElement of sortedElements) {
    const object = await createCreativeFabricObject(bridge.api, baseElement, mode);
    if (token !== creativeFabricRenderToken || creativeFabricBridge !== bridge) return null;
    if (object) objects.push(object);
  }
  bridge.mutingEvents = true;
  try {
    objects.forEach((object) => canvas.add(object));
    syncCreativeFabricSelectionFromState({ render: false });
    canvas.calcOffset?.();
    canvas.requestRenderAll();
  } finally {
    bridge.mutingEvents = false;
  }
  return canvas;
}

export function renderCreativeStageStudioV3(stage, mode) {
  if (!stage) return;
  if (normalizeCreativeMode(mode) === 'video' && creativeHtmlMotionClip) {
    if (renderCreativeHtmlMotionStageStudioV3(stage)) return;
  }
  if (creativeSceneDoc.elements.some((element) => element.type === 'hyperframes')) {
    disposeCreativeFabricBridge();
    creativeFabricLastRenderPromise = Promise.resolve(null);
    renderCreativeDomStageStudioV3(stage, mode);
    return;
  }
  if (!isCreativeFabricRendererAvailable(mode)) {
    disposeCreativeFabricBridge();
    creativeFabricLastRenderPromise = Promise.resolve(null);
    renderCreativeDomStageStudioV3(stage, mode);
    return;
  }
  stage.onmousedown = null;
  stage.onclick = null;
  creativeFabricLastRenderPromise = renderCreativeFabricStageStudioV3(stage, mode).catch((err) => {
    console.warn('Creative Fabric renderer fell back to DOM stage.', err);
    disposeCreativeFabricBridge();
    renderCreativeDomStageStudioV3(stage, mode);
    return null;
  });
}

function flushCreativeFabricRenderForExport() {
  const canvas = creativeFabricBridge?.canvas;
  if (!canvas) return null;
  try {
    canvas.cancelRequestedRender?.();
    canvas.renderAll?.();
  } catch {}
  return canvas;
}

export function prepareCreativeFabricCanvasForCleanExport() {
  const canvas = creativeFabricBridge?.canvas;
  if (!canvas) return () => {};
  const activeObject = typeof canvas.getActiveObject === 'function' ? canvas.getActiveObject() : null;
  const activeObjects = typeof canvas.getActiveObjects === 'function' ? canvas.getActiveObjects().slice() : [];
  const previousSkipTargetFind = canvas.skipTargetFind;
  const previousSelection = canvas.selection;
  creativeFabricBridge.mutingEvents = true;
  try {
    canvas.discardActiveObject?.();
    canvas.skipTargetFind = true;
    canvas.selection = false;
    canvas.cancelRequestedRender?.();
    canvas.renderAll?.();
  } catch {}
  return () => {
    try {
      canvas.skipTargetFind = previousSkipTargetFind;
      canvas.selection = previousSelection;
      if (activeObject && typeof canvas.setActiveObject === 'function') {
        canvas.setActiveObject(activeObject);
      } else if (activeObjects.length === 1 && typeof canvas.setActiveObject === 'function') {
        canvas.setActiveObject(activeObjects[0]);
      }
      canvas.requestRenderAll?.();
    } catch {
      try { canvas.discardActiveObject?.(); } catch {}
    } finally {
      creativeFabricBridge.mutingEvents = false;
    }
  };
}

export function getActiveCreativeFabricExportCanvas() {
  flushCreativeFabricRenderForExport();
  const sourceCanvas = creativeFabricBridge?.canvas?.lowerCanvasEl;
  return sourceCanvas instanceof HTMLCanvasElement ? sourceCanvas : null;
}

export function clampCreativeStageZoom(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 1;
  return Math.min(CREATIVE_STAGE_ZOOM_MAX, Math.max(CREATIVE_STAGE_ZOOM_MIN, numeric));
}

function getCreativeStageViewportMetrics() {
  const scrollEl = document.getElementById('canvas-creative-stage-scroll');
  const scalerEl = document.getElementById('canvas-creative-stage-scaler');
  const frameEl = document.getElementById('canvas-creative-stage-frame');
  const zoomLabelEl = document.getElementById('canvas-creative-stage-zoom');
  if (!scrollEl || !scalerEl || !frameEl) return null;
  const naturalWidth = Math.max(
    Number(frameEl.offsetWidth) || 0,
    Number(frameEl.scrollWidth) || 0,
    (Number(creativeSceneDoc?.width) || 0) + 28
  );
  const naturalHeight = Math.max(
    Number(frameEl.offsetHeight) || 0,
    Number(frameEl.scrollHeight) || 0,
    (Number(creativeSceneDoc?.height) || 0) + 28
  );
  const availableWidth = Math.max(120, (Number(scrollEl.clientWidth) || 0) - 24);
  const availableHeight = Math.max(120, (Number(scrollEl.clientHeight) || 0) - 24);
  const fitZoom = clampCreativeStageZoom(Math.min(
    1,
    availableWidth / Math.max(1, naturalWidth),
    availableHeight / Math.max(1, naturalHeight)
  ));
  return { scrollEl, scalerEl, frameEl, zoomLabelEl, naturalWidth, naturalHeight, availableWidth, availableHeight, fitZoom };
}

function syncCreativeStageZoomViewport(options = {}) {
  const metrics = getCreativeStageViewportMetrics();
  if (!metrics) return 1;
  const nextZoom = creativeStageZoomMode === 'manual'
    ? clampCreativeStageZoom(creativeStageZoom)
    : metrics.fitZoom;
  const signature = [
    normalizeCreativeMode(window.currentCreativeMode) || 'none',
    `${Number(creativeSceneDoc?.width) || 0}x${Number(creativeSceneDoc?.height) || 0}`,
    canvasFullscreenMode ? 'fullscreen' : 'docked',
    `${metrics.availableWidth}x${metrics.availableHeight}`,
    creativeStageZoomMode,
    nextZoom.toFixed(3),
  ].join('|');
  creativeStageZoom = nextZoom;
  if (!options.force && signature === creativeStageViewportSignature) {
    if (metrics.zoomLabelEl) metrics.zoomLabelEl.textContent = `${Math.round(nextZoom * 100)}%`;
    return nextZoom;
  }
  creativeStageViewportSignature = signature;
  metrics.frameEl.style.transform = `scale(${nextZoom})`;
  metrics.scalerEl.style.width = `${Math.max(1, Math.round(metrics.naturalWidth * nextZoom))}px`;
  metrics.scalerEl.style.height = `${Math.max(1, Math.round(metrics.naturalHeight * nextZoom))}px`;
  creativeFabricBridge?.canvas?.calcOffset?.();
  if (metrics.zoomLabelEl) metrics.zoomLabelEl.textContent = `${Math.round(nextZoom * 100)}%`;
  if (options.center !== false && nextZoom <= metrics.fitZoom + 0.001) {
    metrics.scrollEl.scrollLeft = 0;
    metrics.scrollEl.scrollTop = 0;
  }
  return nextZoom;
}

export function scheduleCreativeStageViewportSync(options = {}) {
  if (creativeStageViewportRaf) cancelAnimationFrame(creativeStageViewportRaf);
  creativeStageViewportRaf = requestAnimationFrame(() => {
    creativeStageViewportRaf = 0;
    syncCreativeStageZoomViewport(options);
  });
}

export function ensureCreativeStageResizeObserver(scrollEl) {
  if (creativeStageResizeObserver && creativeStageObservedScroll && creativeStageObservedScroll !== scrollEl) {
    creativeStageResizeObserver.unobserve(creativeStageObservedScroll);
    creativeStageObservedScroll = null;
  }
  if (!scrollEl || typeof ResizeObserver === 'undefined') return;
  if (!creativeStageResizeObserver) {
    creativeStageResizeObserver = new ResizeObserver(() => {
      scheduleCreativeStageViewportSync({ force: true, center: creativeStageZoomMode !== 'manual' });
    });
  }
  if (creativeStageObservedScroll === scrollEl) return;
  creativeStageResizeObserver.observe(scrollEl);
  creativeStageObservedScroll = scrollEl;
}

function canvasZoomCreativeStageOut() {
  const metrics = getCreativeStageViewportMetrics();
  const baseZoom = creativeStageZoomMode === 'manual'
    ? creativeStageZoom
    : (metrics?.fitZoom || creativeStageZoom || 1);
  creativeStageZoomMode = 'manual';
  creativeStageZoom = clampCreativeStageZoom(baseZoom - CREATIVE_STAGE_ZOOM_STEP);
  creativeStageViewportSignature = '';
  syncCreativeStageZoomViewport({ force: true, center: false });
}

function canvasZoomCreativeStageIn() {
  const metrics = getCreativeStageViewportMetrics();
  const baseZoom = creativeStageZoomMode === 'manual'
    ? creativeStageZoom
    : (metrics?.fitZoom || creativeStageZoom || 1);
  creativeStageZoomMode = 'manual';
  creativeStageZoom = clampCreativeStageZoom(baseZoom + CREATIVE_STAGE_ZOOM_STEP);
  creativeStageViewportSignature = '';
  syncCreativeStageZoomViewport({ force: true, center: false });
}

function canvasZoomCreativeStageToFit() {
  creativeStageZoomMode = 'auto';
  creativeStageViewportSignature = '';
  syncCreativeStageZoomViewport({ force: true, center: true });
}

let _creativeRpCollapsed = false;
function canvasToggleCreativePropertiesCollapsed() {
  const shell = document.getElementById('canvas-creative-shell');
  if (!shell) return;
  _creativeRpCollapsed = !_creativeRpCollapsed;
  shell.classList.toggle('is-properties-collapsed', _creativeRpCollapsed);
  const ic = document.getElementById('canvas-creative-rp-collapse-icon');
  if (ic) ic.setAttribute('icon', _creativeRpCollapsed ? 'solar:alt-arrow-left-bold-duotone' : 'solar:alt-arrow-right-bold-duotone');
}
function canvasStartCreativePropertiesResize(event) {
  event.preventDefault();
  const shell = document.getElementById('canvas-creative-shell');
  const layout = shell?.querySelector('.creative-studio-layout');
  if (!shell || !layout) return;
  const startX = event.clientX;
  const startW = parseInt(getComputedStyle(shell).getPropertyValue('--crv-rp-w')) || 280;
  const layoutWidth = layout.getBoundingClientRect().width;
  const onMove = (e) => {
    const delta = startX - e.clientX;
    const next = Math.max(220, Math.min(Math.round(layoutWidth * 0.7), startW + delta));
    shell.style.setProperty('--crv-rp-w', `${next}px`);
  };
  const onUp = () => {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };
  document.body.style.cursor = 'ew-resize';
  document.body.style.userSelect = 'none';
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

// Map-style mouse-wheel zoom for the creative stage. Wheel = zoom; ctrl+wheel also = zoom.
export function canvasInstallCreativeStageWheelZoom() {
  const scrollEl = document.getElementById('canvas-creative-stage-scroll');
  if (!scrollEl || scrollEl._creativeWheelZoomBound) return;
  scrollEl._creativeWheelZoomBound = true;
  scrollEl.addEventListener('wheel', (e) => {
    if (!isStructuredCreativeMode(normalizeCreativeMode(window.currentCreativeMode))) return;
    // Ctrl/Cmd+wheel = zoom (Figma/Canva convention). Plain wheel = pan; shift+wheel = horizontal pan.
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const direction = e.deltaY > 0 ? -1 : 1;
      const factor = 1 + (Math.min(Math.abs(e.deltaY), 50) / 200) * direction;
      const metrics = getCreativeStageViewportMetrics();
      const baseZoom = creativeStageZoomMode === 'manual'
        ? creativeStageZoom
        : (metrics?.fitZoom || creativeStageZoom || 1);
      const nextZoom = clampCreativeStageZoom(baseZoom * factor);
      creativeStageZoomMode = 'manual';
      creativeStageZoom = nextZoom;
      creativeStageViewportSignature = '';
      syncCreativeStageZoomViewport({ force: true, center: false });
      return;
    }
    let dx = Number(e.deltaX) || 0;
    let dy = Number(e.deltaY) || 0;
    if (e.shiftKey && dx === 0) { dx = dy; dy = 0; }
    if (!dx && !dy) return;
    e.preventDefault();
    scrollEl.scrollLeft += dx;
    scrollEl.scrollTop += dy;
  }, { passive: false });
}

export function canvasInstallCreativeStageSelectionClear() {
  const scrollEl = document.getElementById('canvas-creative-stage-scroll');
  if (!scrollEl || scrollEl._creativeSelectionClearBound) return;
  scrollEl._creativeSelectionClearBound = true;
  scrollEl.addEventListener('mousedown', (event) => {
    if (!isStructuredCreativeMode(normalizeCreativeMode(window.currentCreativeMode))) return;
    if (event.button !== 0 || !creativeSelectedId) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const stageEl = document.getElementById('canvas-creative-stage');
    if (stageEl?.contains(target)) return;
    setCreativeSelection(null);
  });
}
window.canvasToggleCreativePropertiesCollapsed = canvasToggleCreativePropertiesCollapsed;
window.canvasStartCreativePropertiesResize = canvasStartCreativePropertiesResize;
window.canvasZoomCreativeStageIn = canvasZoomCreativeStageIn;
window.canvasZoomCreativeStageOut = canvasZoomCreativeStageOut;
window.canvasZoomCreativeStageToFit = canvasZoomCreativeStageToFit;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setCreativeStageLastMode(value) { return (creativeStageLastMode = value); }
export function setCreativeStageViewportSignature(value) { return (creativeStageViewportSignature = value); }
export function setCreativeStageZoomMode(value) { return (creativeStageZoomMode = value); }
