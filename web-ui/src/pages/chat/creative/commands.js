// Agent commands for creative scenes.
import { wsSend } from '../../../ws.js';
import {
  creativeSceneDoc, creativeSelectedId, creativeTimelineMs, getSelectedCreativeElement, setCreativeSceneDoc, setCreativeSelection,
  setCreativeTimelinePosition,
} from './scene-state.js';
import { createSceneDocument, executeSceneGraphOps } from './scene-graph.js';
import { ensureCreativeFeatureRuntime } from './feature-loaders.js';
import { applySessionCreativeMode, normalizeCreativeMode } from './mode.js';
import { persistActiveChat, syncActiveChat } from '../session/session-switch.js';
import { setAgentSessionId } from '../session/session-store.js';
import { _loadSessionFromServer } from '../session/session-loading.js';
import { clearCreativeHtmlMotionClip, creativeHtmlMotionClip } from './html-motion-clips.js';
import { compositionHistoryAction, compositionId } from './composition.js';
import { createCreativeLocalId, findCreativeElementInDoc, getCreativeTimelineDurationMs, snapCreativeTimelineMs } from './stage-gestures.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';
import { creativeWorkspaceRuntimeContext, creativeWorkspaceRuntimeModule, loadCreativeWorkspaceRuntime } from './studio-view.js';
import { summarizeCreativeSceneForCommand } from './scene-quality.js';
import { VIDEO_EXTENSIONS } from '../composer/attachments.js';
import { CREATIVE_BRIDGE_ID } from './bridge-events.js';

export function getCreativeCommandSelectedElement() {
  const selected = getSelectedCreativeElement();
  return selected ? JSON.parse(JSON.stringify(selected)) : null;
}

export function sendCreativeCommandResult(sourceMessage, payload = {}) {
  // Carry the bridge id: the gateway drops results that are not pinned to the commanded bridge.
  if (payload.bare === true) return wsSend({ type: 'creative_command_result', bridgeId: CREATIVE_BRIDGE_ID, commandId: String(sourceMessage?.commandId || ''), sessionId: String(sourceMessage?.sessionId || ''), success: false, error: payload.error || '', data: null, timestamp: Date.now() }); // refusals never carry the active editor's scene
  wsSend({
    type: 'creative_command_result',
    bridgeId: CREATIVE_BRIDGE_ID,
    commandId: String(sourceMessage?.commandId || ''),
    sessionId: String(sourceMessage?.sessionId || window.activeChatSessionId || window.agentSessionId || ''),
    success: payload.success === true,
    error: payload.error || '',
    data: payload.data || null,
    sceneSummary: payload.sceneSummary || summarizeCreativeSceneForCommand(),
    selectedElement: payload.selectedElement === undefined ? getCreativeCommandSelectedElement() : payload.selectedElement,
    snapshot: payload.snapshot || null,
    snapshots: Array.isArray(payload.snapshots) ? payload.snapshots : [],
    timestamp: Date.now(),
  });
}

function isCreativeCommandForActiveSession(message, activeSessionId = window.activeChatSessionId || window.agentSessionId || '') {
  const sid = String(message?.sessionId || '').trim();
  const activeSid = String(activeSessionId || '').trim();
  return !!sid && !!activeSid && sid === activeSid;
}

export async function ensureCreativeCommandSessionActive(message, options = {}) {
  const sid = String(message?.sessionId || '').trim();
  if (!sid) return false;
  const previousActiveSessionId = String(options.previousActiveSessionId || window.activeChatSessionId || '').trim();
  if (isCreativeCommandForActiveSession(message)) {
    const activeMode = normalizeCreativeMode(message?.creativeMode);
    if (activeMode && normalizeCreativeMode(window.currentCreativeMode) !== activeMode) {
      applySessionCreativeMode(sid, activeMode, { resetScene: message?.resetScene === true });
    }
    return true;
  }

  let sess = window.chatSessions.find((session) => session.id === sid);
  if (!sess) {
    sess = {
      id: sid,
      title: 'Telegram creative session',
      history: [],
      processLog: [],
      creativeMode: normalizeCreativeMode(message?.creativeMode),
      canvasProjectRoot: null,
      canvasProjectLabel: null,
      canvasProjectLink: null,
      creativeSceneDoc: null,
      creativeSelectedId: null,
      creativeTimelineMs: 0,
      creativeHistoryPast: [],
      creativeHistoryFuture: [],
      creativeHtmlMotionClip: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      source: 'telegram',
      automated: true,
      unread: true,
      _needsServerLoad: true,
    };
    window.chatSessions.push(sess);
  }

  const background = previousActiveSessionId && previousActiveSessionId !== sid;
  const previousSuppress = window.__pmSuppressCreativeAutoOpen;
  if (background) window.__pmSuppressCreativeAutoOpen = true;
  window.activeChatSessionId = sid;
  setAgentSessionId(sid);
  if (sess._needsServerLoad) await _loadSessionFromServer(sid);
  const mode = normalizeCreativeMode(message?.creativeMode || sess.creativeMode);
  if (mode) applySessionCreativeMode(sid, mode, { resetScene: message?.resetScene === true, persist: true });
  if (background) {
    window.activeChatSessionId = previousActiveSessionId;
    setAgentSessionId(previousActiveSessionId);
    window.__pmSuppressCreativeAutoOpen = previousSuppress;
    return true;
  }
  window.__pmSuppressCreativeAutoOpen = previousSuppress;
  syncActiveChat();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (typeof window.renderChatMessages === 'function') window.renderChatMessages();
  if (typeof window.setMode === 'function') window.setMode('chat');
  return isCreativeCommandForActiveSession(message);
}

function getCreativeCommandTargetIds(payload = {}) {
  const ids = Array.isArray(payload.ids)
    ? payload.ids.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  if (!ids.length && payload.id) ids.push(String(payload.id || '').trim());
  if (!ids.length && creativeSelectedId) ids.push(creativeSelectedId);
  const known = new Set((creativeSceneDoc?.elements || []).map((element) => element.id));
  return [...new Set(ids)].filter((id) => known.has(id));
}

export function getCreativeElementsBounds(elements = []) {
  const valid = elements.filter(Boolean);
  if (!valid.length) return null;
  const left = Math.min(...valid.map((element) => Number(element.x) || 0));
  const top = Math.min(...valid.map((element) => Number(element.y) || 0));
  const right = Math.max(...valid.map((element) => (Number(element.x) || 0) + (Number(element.width) || 0)));
  const bottom = Math.max(...valid.map((element) => (Number(element.y) || 0) + (Number(element.height) || 0)));
  return { left, top, right, bottom, width: right - left, height: bottom - top, centerX: left + ((right - left) / 2), centerY: top + ((bottom - top) / 2) };
}

function commitCreativeCommandDoc(nextDoc, options = {}) {
  setCreativeSceneDoc(createSceneDocument(nextDoc), { render: false, recordHistory: true });
  if (options.selectedId !== undefined) setCreativeSelection(options.selectedId, { render: false });
  renderCreativeWorkspace();
  persistActiveChat();
}

function isProbablyDarkColor(value) {
  const raw = String(value || '').trim();
  const hex = raw.match(/^#?([0-9a-f]{6})$/i)?.[1];
  if (!hex) return false;
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  return ((0.2126 * r) + (0.7152 * g) + (0.0722 * b)) < 115;
}

export function normalizeCreativeCommandPatch(payload = {}) {
  const patch = payload.patch && typeof payload.patch === 'object' ? { ...payload.patch } : {};
  const props = payload.props && typeof payload.props === 'object' ? payload.props : {};
  const style = payload.style && typeof payload.style === 'object' ? payload.style : {};
  const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
  const directTopLevelKeys = new Set(['x', 'y', 'width', 'height', 'rotation', 'opacity', 'zIndex', 'locked', 'visible']);
  const metaAliasKeys = new Set([
    'text', 'content', 'fontSize', 'fontWeight', 'fontFamily', 'fontStyle', 'lineHeight', 'letterSpacing',
    'textAlign', 'align', 'fill', 'color', 'stroke', 'strokeWidth', 'radius', 'shadow', 'blendMode',
    'source', 'fit', 'position', 'iconName', 'background', 'backgroundColor',
  ]);
  Object.assign(patch, props);
  const applyMetaValue = (key, value) => {
    const normalizedKey = key === 'text' ? 'content'
      : key === 'align' ? 'textAlign'
      : key;
    patch[`meta.${normalizedKey}`] = value;
  };
  Object.entries(style).forEach(([key, value]) => {
    if (directTopLevelKeys.has(key)) patch[key] = value;
    else applyMetaValue(key, value);
  });
  Object.entries(meta).forEach(([key, value]) => {
    applyMetaValue(key, value);
  });
  Object.entries(payload || {}).forEach(([key, value]) => {
    if (['id', 'patch', 'props', 'style', 'meta'].includes(key)) return;
    if (directTopLevelKeys.has(key)) patch[key] = value;
    else if (metaAliasKeys.has(key)) applyMetaValue(key, value);
  });
  return patch;
}

export function normalizeCreativeCommandOps(payload = {}) {
  const rawOps = Array.isArray(payload.ops)
    ? payload.ops
    : (Array.isArray(payload.operations) ? payload.operations : []);
  const canvasPatch = {};
  const ops = [];
  rawOps.forEach((rawOp) => {
    if (!rawOp || typeof rawOp !== 'object') return;
    const rawKind = String(rawOp.op || rawOp.action || rawOp.type || '').trim();
    const kind = rawKind.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`).replace(/[\s-]+/g, '_').toLowerCase();
    if (kind === 'set_canvas' || kind === 'setcanvas' || kind === 'canvas') {
      ['width', 'height', 'durationMs', 'frameRate'].forEach((key) => {
        if (Number.isFinite(Number(rawOp[key]))) canvasPatch[key] = Number(rawOp[key]);
      });
      if (typeof rawOp.background === 'string' && rawOp.background.trim()) canvasPatch.background = rawOp.background.trim();
      return;
    }
    if (kind === 'update_element' || kind === 'updateelement' || kind === 'set') {
      const id = String(rawOp.id || rawOp.elementId || '').trim();
      if (!id) return;
      const patch = normalizeCreativeCommandPatch(rawOp);
      ops.push({ op: 'set', id, patch });
      return;
    }
    if (kind === 'add_element' || kind === 'addelement' || kind === 'add') {
      const nestedElement = rawOp.element && typeof rawOp.element === 'object' && !Array.isArray(rawOp.element)
        ? rawOp.element
        : null;
      const source = nestedElement
        ? { ...rawOp, ...nestedElement, element: undefined }
        : rawOp;
      const elementType = String(source.elementType || source.kind || source.nodeType || source.layerType || '').trim()
        || String(nestedElement?.type || '').trim()
        || (kind === 'add' ? String(rawOp.type || '').trim() : '');
      ops.push({ ...source, op: 'add', type: elementType || String(source.type || '').trim() || 'shape' });
      return;
    }
    if (kind === 'delete_element' || kind === 'deleteelement' || kind === 'delete' || kind === 'remove') {
      ops.push({ op: 'delete', id: rawOp.id || rawOp.elementId });
      return;
    }
    if (kind === 'move_element' || kind === 'moveelement' || kind === 'move') {
      const id = String(rawOp.id || rawOp.elementId || '').trim();
      if (!id) return;
      ops.push({ op: 'move', id, patch: { x: rawOp.x ?? rawOp.patch?.x, y: rawOp.y ?? rawOp.patch?.y } });
      return;
    }
    if (kind === 'resize_element' || kind === 'resizeelement' || kind === 'resize') {
      const id = String(rawOp.id || rawOp.elementId || '').trim();
      if (!id) return;
      ops.push({ op: 'resize', id, patch: { width: rawOp.width ?? rawOp.patch?.width, height: rawOp.height ?? rawOp.patch?.height } });
      return;
    }
    if (kind === 'set_keyframes' || kind === 'setkeyframes') {
      const id = String(rawOp.id || rawOp.elementId || '').trim();
      if (!id) return;
      ops.push({ op: 'set-keyframes', id, patch: { keyframes: rawOp.keyframes || rawOp.patch?.keyframes || [] } });
      return;
    }
    if (kind === 'add_keyframe' || kind === 'addkeyframe') {
      const id = String(rawOp.id || rawOp.elementId || '').trim();
      if (!id) return;
      ops.push({ op: 'add-keyframe', id, patch: rawOp.patch || rawOp.keyframe || rawOp });
      return;
    }
    if (kind === 'delete_keyframe' || kind === 'deletekeyframe') {
      const id = String(rawOp.id || rawOp.elementId || '').trim();
      if (!id) return;
      ops.push({ op: 'delete-keyframe', id, keyframeId: rawOp.keyframeId || rawOp.idKeyframe || rawOp.patch?.id });
      return;
    }
    if (kind === 'add_animation_preset' || kind === 'addanimationpreset' || kind === 'apply_animation') {
      const id = String(rawOp.id || rawOp.elementId || '').trim();
      if (!id) return;
      ops.push({
        op: 'add-animation-preset',
        id,
        preset: rawOp.preset || rawOp.presetId || rawOp.animation,
        startMs: rawOp.startMs ?? rawOp.atMs ?? rawOp.patch?.startMs,
        durationMs: rawOp.durationMs ?? rawOp.patch?.durationMs,
      });
      return;
    }
    ops.push(rawOp);
  });
  return { ops, canvasPatch };
}

export function applyCreativeArrangeCommand(payload = {}) {
  const action = String(payload.action || '').trim().toLowerCase();
  const ids = getCreativeCommandTargetIds(payload);
  if (!action) throw new Error('arrange requires action.');
  if (!ids.length) throw new Error('arrange needs at least one target element or a selected element.');
  const idSet = new Set(ids);
  const elements = creativeSceneDoc.elements || [];
  const selectedElements = elements.filter((element) => idSet.has(element.id));
  const selectedBounds = getCreativeElementsBounds(selectedElements);
  const docBounds = { left: 0, top: 0, right: creativeSceneDoc.width, bottom: creativeSceneDoc.height, width: creativeSceneDoc.width, height: creativeSceneDoc.height, centerX: creativeSceneDoc.width / 2, centerY: creativeSceneDoc.height / 2 };
  const targetBounds = String(payload.target || 'canvas').toLowerCase() === 'selection' && selectedBounds ? selectedBounds : docBounds;
  let nextElements = elements.map((element) => ({ ...element, meta: JSON.parse(JSON.stringify(element.meta || {})) }));
  let selectedId = creativeSelectedId;

  if (action === 'delete') {
    nextElements = nextElements.filter((element) => !idSet.has(element.id));
    selectedId = nextElements[nextElements.length - 1]?.id || null;
  } else if (action === 'lock' || action === 'unlock' || action === 'show' || action === 'hide') {
    nextElements = nextElements.map((element) => idSet.has(element.id)
      ? { ...element, locked: action === 'lock' ? true : action === 'unlock' ? false : element.locked, visible: action === 'show' ? true : action === 'hide' ? false : element.visible }
      : element);
  } else if (action === 'duplicate') {
    const offsetX = Number.isFinite(Number(payload.offsetX)) ? Number(payload.offsetX) : 24;
    const offsetY = Number.isFinite(Number(payload.offsetY)) ? Number(payload.offsetY) : 24;
    const maxZ = nextElements.reduce((max, element) => Math.max(max, Number(element.zIndex) || 0), 0);
    const clones = selectedElements.map((element, index) => ({
      ...JSON.parse(JSON.stringify(element)),
      id: createCreativeLocalId(element.type || 'el'),
      x: (Number(element.x) || 0) + offsetX,
      y: (Number(element.y) || 0) + offsetY,
      zIndex: maxZ + index + 1,
    }));
    nextElements = [...nextElements, ...clones];
    selectedId = clones[clones.length - 1]?.id || selectedId;
  } else if (action === 'layer') {
    const layer = String(payload.layer || '').trim().toLowerCase();
    if (!['front', 'back', 'forward', 'backward'].includes(layer)) throw new Error('layer action requires layer front, back, forward, or backward.');
    const sorted = nextElements.slice().sort((a, b) => (Number(a.zIndex) || 0) - (Number(b.zIndex) || 0));
    const moveById = (id, direction) => {
      const index = sorted.findIndex((element) => element.id === id);
      const swapIndex = index + direction;
      if (index < 0 || swapIndex < 0 || swapIndex >= sorted.length) return;
      const tmp = sorted[index];
      sorted[index] = sorted[swapIndex];
      sorted[swapIndex] = tmp;
    };
    if (layer === 'front') {
      ids.forEach((id) => {
        const index = sorted.findIndex((element) => element.id === id);
        if (index >= 0) sorted.push(sorted.splice(index, 1)[0]);
      });
    } else if (layer === 'back') {
      [...ids].reverse().forEach((id) => {
        const index = sorted.findIndex((element) => element.id === id);
        if (index >= 0) sorted.unshift(sorted.splice(index, 1)[0]);
      });
    } else {
      ids.forEach((id) => moveById(id, layer === 'forward' ? 1 : -1));
    }
    nextElements = sorted.map((element, index) => ({ ...element, zIndex: index }));
  } else if (action === 'align' || action === 'center') {
    const align = action === 'center'
      ? (String(payload.axis || 'both').toLowerCase() === 'x' ? 'center' : String(payload.axis || 'both').toLowerCase() === 'y' ? 'middle' : 'both')
      : String(payload.align || '').trim().toLowerCase();
    nextElements = nextElements.map((element) => {
      if (!idSet.has(element.id)) return element;
      const patch = {};
      if (align === 'left') patch.x = targetBounds.left;
      if (align === 'right') patch.x = targetBounds.right - element.width;
      if (align === 'center' || align === 'both') patch.x = targetBounds.centerX - (element.width / 2);
      if (align === 'top') patch.y = targetBounds.top;
      if (align === 'bottom') patch.y = targetBounds.bottom - element.height;
      if (align === 'middle' || align === 'both') patch.y = targetBounds.centerY - (element.height / 2);
      return { ...element, ...patch };
    });
  } else if (action === 'distribute') {
    const axis = String(payload.axis || 'x').toLowerCase() === 'y' ? 'y' : 'x';
    const ordered = selectedElements.slice().sort((a, b) => (axis === 'x' ? a.x - b.x : a.y - b.y));
    if (ordered.length < 3) throw new Error('distribute requires at least three target elements.');
    const first = ordered[0];
    const last = ordered[ordered.length - 1];
    const start = axis === 'x' ? first.x : first.y;
    const end = axis === 'x' ? last.x : last.y;
    const step = (end - start) / Math.max(1, ordered.length - 1);
    const patches = new Map(ordered.map((element, index) => [element.id, start + (step * index)]));
    nextElements = nextElements.map((element) => idSet.has(element.id)
      ? { ...element, [axis]: patches.get(element.id) ?? element[axis] }
      : element);
  } else {
    throw new Error(`Unknown arrange action: ${action}`);
  }

  commitCreativeCommandDoc({ ...creativeSceneDoc, elements: nextElements }, { selectedId });
  return { action, ids, selectedId };
}

export function applyCreativeStyleCommand(payload = {}) {
  const ids = getCreativeCommandTargetIds(payload);
  if (!ids.length) throw new Error('apply_style needs at least one target element or a selected element.');
  const style = payload.style && typeof payload.style === 'object' ? payload.style : {};
  const meta = payload.meta && typeof payload.meta === 'object' ? payload.meta : {};
  const directStyleKeys = new Set(['opacity', 'rotation', 'width', 'height', 'x', 'y', 'zIndex', 'locked', 'visible']);
  const directMetaKeys = new Set([
    'color', 'fill', 'fontSize', 'fontWeight', 'fontFamily', 'fontStyle', 'lineHeight', 'letterSpacing',
    'textAlign', 'align', 'stroke', 'strokeWidth', 'radius', 'shadow', 'blendMode', 'background', 'backgroundColor',
  ]);
  Object.entries(payload || {}).forEach(([key, value]) => {
    if (['ids', 'id', 'style', 'meta'].includes(key)) return;
    if (directStyleKeys.has(key)) style[key] = value;
    else if (directMetaKeys.has(key)) meta[key === 'align' ? 'textAlign' : key] = value;
  });
  if (!Object.keys(style).length && !Object.keys(meta).length) throw new Error('apply_style requires style or meta.');
  const ops = ids.map((id) => ({
    op: 'set',
    id,
    patch: {
      ...style,
      ...Object.fromEntries(Object.entries(meta).map(([key, value]) => [`meta.${key}`, value])),
    },
  }));
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, ops);
  commitCreativeCommandDoc(nextDoc, { selectedId: ids[ids.length - 1] || creativeSelectedId });
  return { styledIds: ids, styleKeys: Object.keys(style), metaKeys: Object.keys(meta) };
}

export function applyCreativeFitAssetCommand(payload = {}) {
  const id = String(payload.id || creativeSelectedId || '').trim();
  if (!id) throw new Error('fit_asset requires id or selected element.');
  const element = findCreativeElementInDoc(creativeSceneDoc, id);
  if (!element) throw new Error(`Element not found: ${id}`);
  const metaPatch = {};
  if (typeof payload.source === 'string' && payload.source.trim()) metaPatch.source = payload.source.trim();
  if (typeof payload.fit === 'string' && payload.fit.trim()) metaPatch.fit = payload.fit.trim();
  if (typeof payload.position === 'string' && payload.position.trim()) metaPatch.position = payload.position.trim();
  if (Number.isFinite(Number(payload.radius))) metaPatch.radius = Number(payload.radius);
  if (!Object.keys(metaPatch).length) throw new Error('fit_asset requires source, fit, position, or radius.');
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
    op: 'set',
    id,
    patch: Object.fromEntries(Object.entries(metaPatch).map(([key, value]) => [`meta.${key}`, value])),
  }]);
  commitCreativeCommandDoc(nextDoc, { selectedId: id });
  return { id, meta: metaPatch };
}

function inferCreativeAssetType(source = '', explicitType = '') {
  const requested = String(explicitType || '').trim().toLowerCase();
  if (requested === 'image' || requested === 'video' || requested === 'audio') return requested;
  const ext = String(source || '').split('?')[0].split('#')[0].split('.').pop().toLowerCase();
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'].includes(ext)) return 'audio';
  return 'image';
}

export function applyCreativeAddAssetCommand(payload = {}) {
  const source = String(payload.source || payload.path || payload.url || '').trim();
  if (!source) throw new Error('add_asset requires source.');
  const type = inferCreativeAssetType(source, payload.assetType || payload.type);
  if (normalizeCreativeMode(window.currentCreativeMode) === 'video' && creativeHtmlMotionClip) {
    clearCreativeHtmlMotionClip({ render: false, persist: false });
  }
  const meta = payload.meta && typeof payload.meta === 'object' ? { ...payload.meta } : {};
  meta.source = source;
  meta.fit = String(payload.fit || meta.fit || 'cover').trim();
  if (Number.isFinite(Number(payload.radius))) meta.radius = Number(payload.radius);
  if (type === 'video') {
    meta.muted = payload.muted !== false;
    meta.volume = Number.isFinite(Number(payload.volume)) ? Math.max(0, Math.min(1, Number(payload.volume))) : (meta.muted ? 0 : 1);
    meta.trimStartMs = Math.max(0, Number(payload.trimStartMs ?? meta.trimStartMs) || 0);
    if (Number.isFinite(Number(payload.trimEndMs))) meta.trimEndMs = Math.max(0, Number(payload.trimEndMs));
    const explicitStart = payload.startMs ?? payload.timelineStartMs ?? meta.timelineStartMs;
    meta.timelineStartMs = Number.isFinite(Number(explicitStart))
      ? Math.max(0, Number(explicitStart))
      : getCreativeTimelineAppendStartMs();
    if (Number.isFinite(Number(payload.durationMs ?? payload.timelineDurationMs))) {
      meta.timelineDurationMs = Math.max(100, Number(payload.durationMs ?? payload.timelineDurationMs));
    } else if (Number.isFinite(Number(creativeSceneDoc?.durationMs))) {
      meta.timelineDurationMs = Math.max(100, Number(creativeSceneDoc.durationMs));
    }
  } else if (type === 'audio') {
    const explicitStart = payload.startMs ?? payload.timelineStartMs ?? meta.timelineStartMs;
    meta.timelineStartMs = Number.isFinite(Number(explicitStart))
      ? Math.max(0, Number(explicitStart))
      : getCreativeTimelineAppendStartMs();
    if (Number.isFinite(Number(payload.durationMs ?? payload.timelineDurationMs))) {
      meta.timelineDurationMs = Math.max(100, Number(payload.durationMs ?? payload.timelineDurationMs));
    }
    meta.volume = Number.isFinite(Number(payload.volume)) ? Math.max(0, Math.min(1, Number(payload.volume))) : 1;
  }
  const nextDoc = executeSceneGraphOps(creativeSceneDoc, [{
    op: 'add',
    type,
    x: Number.isFinite(Number(payload.x)) ? Number(payload.x) : (type === 'video' ? 0 : Math.round(creativeSceneDoc.width * 0.12)),
    y: Number.isFinite(Number(payload.y)) ? Number(payload.y) : (type === 'video' ? 0 : Math.round(creativeSceneDoc.height * 0.12)),
    width: Number.isFinite(Number(payload.width)) ? Number(payload.width) : (type === 'video' ? Math.round(creativeSceneDoc.width) : Math.round(creativeSceneDoc.width * 0.46)),
    height: Number.isFinite(Number(payload.height)) ? Number(payload.height) : (type === 'video' ? Math.round(creativeSceneDoc.height) : Math.round(creativeSceneDoc.height * 0.46)),
    rotation: Number.isFinite(Number(payload.rotation)) ? Number(payload.rotation) : 0,
    opacity: Number.isFinite(Number(payload.opacity)) ? Number(payload.opacity) : 1,
    zIndex: Number.isFinite(Number(payload.zIndex)) ? Number(payload.zIndex) : (creativeSceneDoc.elements || []).length,
    meta,
  }]);
  const added = nextDoc.elements[nextDoc.elements.length - 1] || null;
  commitCreativeCommandDoc(nextDoc, { selectedId: added?.id || creativeSelectedId });
  return { addedId: added?.id || null, type, source };
}

function getCreativeTimelineAppendStartMs() {
  const elements = Array.isArray(creativeSceneDoc?.elements) ? creativeSceneDoc.elements : [];
  const ends = elements
    .filter((element) => ['video', 'audio'].includes(String(element?.type || '').toLowerCase()))
    .map((element) => {
      const meta = element?.meta || {};
      const start = Math.max(0, Number(meta.timelineStartMs ?? meta.startMs ?? element.startMs) || 0);
      const duration = Math.max(0, Number(meta.timelineDurationMs ?? meta.durationMs ?? element.durationMs) || 0);
      return start + duration;
    })
    .filter((value) => Number.isFinite(value) && value > 0);
  return ends.length ? Math.max(...ends) : 0;
}

function buildCreativeTemplateElements(template, payload = {}, mode = normalizeCreativeMode(window.currentCreativeMode)) {
  const isVideo = mode === 'video';
  const fallbackWidth = isVideo ? 1280 : (template === 'thumbnail' ? 1280 : 1080);
  const fallbackHeight = isVideo ? 720 : (template === 'thumbnail' ? 720 : 1080);
  const width = Number.isFinite(Number(payload.width))
    ? Number(payload.width)
    : (Number.isFinite(Number(creativeSceneDoc?.width)) ? Number(creativeSceneDoc.width) : fallbackWidth);
  const height = Number.isFinite(Number(payload.height))
    ? Number(payload.height)
    : (Number.isFinite(Number(creativeSceneDoc?.height)) ? Number(creativeSceneDoc.height) : fallbackHeight);
  const isPortrait = height > width * 1.12;
  const templateDefaults = {
    quote_card: { title: 'A stronger idea starts here.', subtitle: 'Make the message impossible to miss.', cta: 'Read more', accent: '#d6b75e' },
    thumbnail: { title: 'Big Result, Simple Move', subtitle: 'A polished starter layout ready for editing.', cta: 'Watch now', accent: '#d6b75e' },
    video_promo: { title: 'Launch Better Work', subtitle: 'Fast visuals, sharp motion, ready to export.', cta: 'Learn more', accent: '#d6b75e' },
    app_launch: { title: 'Launch your app with motion', subtitle: 'Show the product, the promise, and the CTA in one clean frame.', cta: 'Try it now', accent: '#2563EB' },
    event_flyer: { title: 'The event starts here', subtitle: 'Date, venue, headline, and reason to show up.', cta: 'Reserve your spot', accent: '#E11D48' },
    testimonial: { title: '“This changed the workflow.”', subtitle: 'Real proof, clean hierarchy, and a strong trust moment.', cta: 'See the story', accent: '#38BDF8' },
    carousel: { title: 'Three reasons this works', subtitle: 'Use slides, cards, and progress markers for a swipeable idea.', cta: 'Swipe through', accent: '#7C3AED' },
    tiktok_caption_reel: { title: 'Hook them in one second', subtitle: 'Bold captions, punchy beats, progress, and CTA.', cta: 'Build faster', accent: '#FF4D2D' },
    audiogram: { title: 'Turn audio into attention', subtitle: 'Waveform, cover art, captions, and progress motion.', cta: 'Listen now', accent: '#16D9FF' },
    product_ad: { title: 'Prometheus Creative', subtitle: 'A polished starter layout ready for editing.', cta: 'Shop now', accent: '#16a34a' },
  };
  const defaults = templateDefaults[template] || { title: 'Prometheus Creative', subtitle: 'A polished starter layout ready for editing.', cta: 'Learn more', accent: '#d6b75e' };
  const background = String(payload.background || (isVideo ? '#101828' : '#f8fafc')).trim();
  const accent = String(payload.accent || defaults.accent).trim();
  const title = String(payload.title || defaults.title).trim();
  const subtitle = String(payload.subtitle || defaults.subtitle).trim();
  const cta = String(payload.cta || defaults.cta).trim();
  const templateDurationMs = isVideo ? Math.max(6000, Number(payload.durationMs) || 9000) : 12000;
  const cardRadius = isVideo ? 28 : 36;
  const z = (index) => index;
  const foreground = isProbablyDarkColor(background) ? '#f8fafc' : '#111827';
  const muted = isProbablyDarkColor(background) ? '#d0d5dd' : '#475467';
  const deco = isPortrait
    ? { x: Math.round(width * 0.62), y: Math.round(height * 0.02), width: Math.round(width * 0.34), height: Math.round(height * 0.34), rotation: 8 }
    : { x: Math.round(width * 0.58), y: -80, width: Math.round(width * 0.42), height: Math.round(height * 0.72), rotation: 8 };
  const titleX = Math.round(width * (isPortrait ? 0.08 : 0.08));
  const titleY = Math.round(height * (isPortrait ? 0.18 : 0.27));
  const titleW = Math.round(width * (isPortrait ? 0.72 : 0.58));
  const subtitleY = Math.round(height * (isPortrait ? 0.39 : 0.53));
  const buttonX = Math.round(width * 0.085);
  const buttonY = Math.round(height * (isPortrait ? 0.62 : 0.72));
  const buttonW = Math.round(width * (isPortrait ? 0.44 : 0.28));
  const buttonH = isVideo ? 58 : 68;
  const baseText = { fontFamily: 'Manrope', color: foreground, lineHeight: 1.05 };
  const elements = [
    { op: 'add', type: 'shape', x: 0, y: 0, width, height, zIndex: z(0), meta: { shape: 'rect', fill: background, radius: 0 } },
    { op: 'add', type: 'shape', ...deco, zIndex: z(1), meta: { shape: 'rect', fill: accent, radius: cardRadius } },
    { op: 'add', type: 'shape', x: Math.round(width * 0.08), y: Math.round(height * 0.12), width: Math.round(width * 0.08), height: Math.round(width * 0.08), zIndex: z(2), meta: { shape: 'circle', fill: accent } },
    { op: 'add', type: 'text', x: titleX, y: titleY, width: titleW, height: isVideo ? 220 : 160, zIndex: z(3), meta: { ...baseText, content: isVideo ? splitCreativeMotionCaptionLines(title, isPortrait ? 22 : 28, 3) : title, fontSize: isVideo ? (isPortrait ? 82 : 66) : 76, fontWeight: 900, lineHeight: isVideo ? 0.96 : 1.05 } },
    { op: 'add', type: 'text', x: Math.round(width * 0.085), y: subtitleY, width: Math.round(width * (isPortrait ? 0.68 : 0.48)), height: isVideo ? 130 : 90, zIndex: z(4), meta: { ...baseText, content: isVideo ? splitCreativeMotionCaptionLines(subtitle, isPortrait ? 34 : 44, 3) : subtitle, fontSize: isVideo ? (isPortrait ? 32 : 25) : 30, fontWeight: 700, lineHeight: 1.16, color: muted } },
    { op: 'add', type: 'shape', x: buttonX, y: buttonY, width: buttonW, height: buttonH, zIndex: z(5), meta: { shape: 'rect', fill: accent, radius: 999 } },
    { op: 'add', type: 'text', x: buttonX + 26, y: buttonY + Math.round(buttonH * 0.24), width: Math.max(120, buttonW - 52), height: 40, zIndex: z(6), meta: { ...baseText, content: cta, fontSize: isVideo ? 20 : 24, fontWeight: 850, color: '#ffffff', textAlign: 'center' } },
  ];
  if (template === 'quote_card') {
    elements.push({ op: 'add', type: 'text', x: Math.round(width * 0.08), y: Math.round(height * 0.08), width: 90, height: 90, zIndex: z(7), meta: { ...baseText, content: '"', fontSize: 120, fontWeight: 900, color: accent } });
  }
  if (template === 'video_promo') {
    const progressY = Math.round(height * 0.92);
    const chipY = Math.round(height * (isPortrait ? 0.52 : 0.64));
    const chipW = Math.round(width * (isPortrait ? 0.24 : 0.17));
    ['MOTION', 'PRESETS', 'EXPORT'].forEach((label, index) => {
      const x = Math.round(width * 0.085) + index * Math.round(chipW * 1.12);
      elements.push({ op: 'add', type: 'shape', x, y: chipY, width: chipW, height: isPortrait ? 58 : 46, zIndex: z(7 + index), meta: { shape: 'rect', fill: index === 1 ? '#111827' : accent, radius: 999, stroke: 'rgba(255,255,255,0.18)', strokeWidth: 1 } });
      elements.push({ op: 'add', type: 'text', x: x + 18, y: chipY + (isPortrait ? 16 : 12), width: chipW - 36, height: 28, zIndex: z(10 + index), meta: { ...baseText, content: label, fontSize: isPortrait ? 20 : 16, fontWeight: 900, color: index === 1 ? foreground : '#ffffff', textAlign: 'center', lineHeight: 1 } });
    });
    elements.push({ op: 'add', type: 'icon', x: Math.round(width * (isPortrait ? 0.78 : 0.77)), y: Math.round(height * (isPortrait ? 0.34 : 0.36)), width: isPortrait ? 118 : 96, height: isPortrait ? 118 : 96, zIndex: z(14), meta: { iconName: 'solar:play-circle-bold-duotone', color: '#ffffff', shadow: '0 18px 52px rgba(0,0,0,0.34)' } });
    elements.push({ op: 'add', type: 'shape', x: Math.round(width * 0.085), y: progressY, width: Math.round(width * 0.82), height: isPortrait ? 14 : 10, opacity: 0.26, zIndex: z(15), meta: { shape: 'rect', fill: '#ffffff', radius: 999 } });
    elements.push({ op: 'add', type: 'shape', x: Math.round(width * 0.085), y: progressY, width: Math.round(width * 0.18), height: isPortrait ? 14 : 10, zIndex: z(16), meta: { shape: 'rect', fill: '#38BDF8', radius: 999, keyframes: [{ id: createCreativeLocalId('kf'), atMs: 0, x: Math.round(width * 0.085), y: progressY, width: Math.round(width * 0.12), height: isPortrait ? 14 : 10, opacity: 1, rotation: 0, ease: 'linear' }, { id: createCreativeLocalId('kf'), atMs: templateDurationMs, x: Math.round(width * 0.085), y: progressY, width: Math.round(width * 0.82), height: isPortrait ? 14 : 10, opacity: 1, rotation: 0, ease: 'linear' }] } });
  }
  if (['app_launch', 'product_ad', 'event_flyer', 'testimonial', 'carousel', 'tiktok_caption_reel', 'audiogram'].includes(template)) {
    const panelX = Math.round(width * (isPortrait ? 0.06 : 0.62));
    const panelY = Math.round(height * (isPortrait ? 0.67 : 0.14));
    const panelW = Math.round(width * (isPortrait ? 0.88 : 0.32));
    const panelH = Math.round(height * (isPortrait ? 0.18 : 0.52));
    const visualX = Math.round(width * (isPortrait ? 0.12 : 0.58));
    const visualY = Math.round(height * (isPortrait ? 0.46 : 0.3));
    const iconName = template === 'audiogram'
      ? 'solar:volume-loud-bold-duotone'
      : template === 'event_flyer'
        ? 'solar:calendar-bold-duotone'
        : template === 'testimonial'
          ? 'solar:chat-round-like-bold-duotone'
          : template === 'app_launch'
            ? 'solar:rocket-2-bold-duotone'
            : 'solar:stars-bold-duotone';
    elements.push(
      { op: 'add', type: 'shape', x: panelX, y: panelY, width: panelW, height: panelH, zIndex: z(18), meta: { shape: 'rect', fill: isProbablyDarkColor(background) ? 'rgba(255,255,255,.08)' : '#ffffff', radius: 30, stroke: 'rgba(255,255,255,.18)', strokeWidth: 1, shadow: '0 26px 80px rgba(0,0,0,.24)' } },
      { op: 'add', type: 'text', x: panelX + 34, y: panelY + 32, width: panelW - 68, height: 90, zIndex: z(19), meta: { ...baseText, content: splitCreativeMotionCaptionLines(subtitle, isPortrait ? 34 : 30, 3), fontSize: isPortrait ? 30 : 22, fontWeight: 800, color: foreground, lineHeight: 1.1 } },
      { op: 'add', type: 'shape', x: panelX + 34, y: panelY + panelH - 78, width: Math.min(panelW - 68, Math.round(width * 0.48)), height: 58, zIndex: z(20), meta: { shape: 'rect', fill: accent, radius: 999 } },
      { op: 'add', type: 'text', x: panelX + 58, y: panelY + panelH - 62, width: Math.min(panelW - 116, Math.round(width * 0.4)), height: 32, zIndex: z(21), meta: { ...baseText, content: cta, fontSize: isPortrait ? 22 : 18, fontWeight: 900, color: '#ffffff', textAlign: 'center', lineHeight: 1 } },
      { op: 'add', type: 'icon', x: visualX, y: visualY, width: isPortrait ? 112 : 96, height: isPortrait ? 112 : 96, zIndex: z(22), meta: { iconName, color: accent, shadow: '0 18px 52px rgba(0,0,0,.32)' } },
    );
    if (template === 'audiogram') {
      const waveY = Math.round(height * (isPortrait ? 0.56 : 0.68));
      for (let i = 0; i < 18; i += 1) {
        const barH = 18 + ((i * 17) % 68);
        elements.push({ op: 'add', type: 'shape', x: Math.round(width * 0.12) + i * Math.round(width * 0.035), y: waveY - Math.round(barH / 2), width: Math.max(6, Math.round(width * 0.012)), height: barH, zIndex: z(30 + i), meta: { shape: 'rect', fill: i % 3 === 0 ? accent : '#ffffff', radius: 999, keyframes: isVideo ? [{ id: createCreativeLocalId('kf'), atMs: 0, x: Math.round(width * 0.12) + i * Math.round(width * 0.035), y: waveY - Math.round(barH / 2), width: Math.max(6, Math.round(width * 0.012)), height: barH * 0.58, opacity: 0.75, rotation: 0, ease: 'sine.inOut' }, { id: createCreativeLocalId('kf'), atMs: Math.round(templateDurationMs / 2), x: Math.round(width * 0.12) + i * Math.round(width * 0.035), y: waveY - Math.round(barH / 2), width: Math.max(6, Math.round(width * 0.012)), height: barH, opacity: 1, rotation: 0, ease: 'sine.inOut' }, { id: createCreativeLocalId('kf'), atMs: templateDurationMs, x: Math.round(width * 0.12) + i * Math.round(width * 0.035), y: waveY - Math.round(barH / 2), width: Math.max(6, Math.round(width * 0.012)), height: barH * 0.68, opacity: 0.82, rotation: 0, ease: 'sine.inOut' }] : [] } });
      }
    }
  }
  return { width, height, background, durationMs: templateDurationMs, elements };
}

function splitCreativeMotionCaptionLines(text = '', maxChars = 24, maxLines = 3) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  words.forEach((word) => {
    const next = current ? `${current} ${word}` : word;
    if (current && next.length > maxChars) {
      lines.push(current);
      current = word;
    } else {
      current = next;
    }
  });
  if (current) lines.push(current);
  if (lines.length <= maxLines) return lines.join('\n');
  return [...lines.slice(0, maxLines - 1), lines.slice(maxLines - 1).join(' ')].join('\n');
}

function buildMotionVisibilityKeyframes(element, startMs, endMs, durationMs, fromY = 36) {
  const base = { x: element.x, y: element.y, width: element.width, height: element.height, rotation: element.rotation || 0 };
  const safeStart = Math.max(0, Number(startMs) || 0);
  const safeEnd = Math.max(safeStart + 180, Number(endMs) || safeStart + 1200);
  const fade = Math.min(220, Math.max(80, Math.round((safeEnd - safeStart) / 7)));
  return [
    { id: createCreativeLocalId('kf'), atMs: 0, ...base, y: base.y + fromY, opacity: 0, ease: 'linear' },
    { id: createCreativeLocalId('kf'), atMs: safeStart, ...base, y: base.y + fromY, opacity: 0, ease: 'linear' },
    { id: createCreativeLocalId('kf'), atMs: Math.min(safeEnd, safeStart + fade), ...base, opacity: element.opacity ?? 1, ease: 'power2.out' },
    { id: createCreativeLocalId('kf'), atMs: Math.max(safeStart, safeEnd - fade), ...base, opacity: element.opacity ?? 1, ease: 'linear' },
    { id: createCreativeLocalId('kf'), atMs: safeEnd, ...base, y: base.y - Math.round(fromY / 2), opacity: 0, ease: 'power2.in' },
    { id: createCreativeLocalId('kf'), atMs: Math.max(safeEnd, durationMs), ...base, y: base.y - Math.round(fromY / 2), opacity: 0, ease: 'linear' },
  ];
}

function buildCaptionReelV2SceneElementsFromMotionInstance(instance = {}) {
  const input = instance.input || {};
  const width = Math.max(320, Number(input.width) || Number(creativeSceneDoc?.width) || 1080);
  const height = Math.max(320, Number(input.height) || Number(creativeSceneDoc?.height) || 1920);
  const durationMs = Math.max(4000, Number(input.durationMs || instance.durationMs) || 9000);
  const brand = input.brand || {};
  const colors = brand.colors || {};
  const fonts = brand.fonts || {};
  const presetKey = String(instance.presetId || input.presetId || input.style?.preset || '').toLowerCase();
  const isBoldTikTok = presetKey.includes('bold') || presetKey.includes('tiktok');
  const background = isBoldTikTok ? '#050608' : (colors.background || '#07111F');
  const panel = isBoldTikTok ? '#111827' : '#0F172A';
  const textColor = colors.text || '#F8FAFC';
  const accent = isBoldTikTok ? '#FF4D2D' : (colors.accent || '#F7C948');
  const accent2 = isBoldTikTok ? '#16D9FF' : (colors.secondary || '#38BDF8');
  const accent3 = isBoldTikTok ? '#FFE45E' : '#8B5CF6';
  const headingFont = isBoldTikTok ? 'Bebas Neue' : (fonts.heading && fonts.heading !== 'Inter' ? fonts.heading : 'Sora');
  const bodyFont = isBoldTikTok ? 'Manrope' : (fonts.body && fonts.body !== 'Inter' ? fonts.body : 'Inter');
  const safeX = Math.round(width * 0.06);
  const prefix = `motion_${String(instance.id || createCreativeLocalId('motion')).replace(/[^a-z0-9_-]/gi, '_')}`;
  const segments = Array.isArray(input.captions?.segments) && input.captions.segments.length
    ? input.captions.segments
    : [{ startMs: 900, endMs: durationMs - 1800, text: input.text?.subtitle || input.text?.body || 'Reusable motion templates powered by Remotion.' }];
  const supportCopy = input.text?.body || input.text?.subtitle || 'Templates, captions, presets, and direct frame review become one reusable motion workflow.';
  const cta = input.text?.cta || 'Build faster with Prometheus';
  const ops = [];
  const add = (element) => {
    ops.push({
      op: 'add',
      ...element,
      id: element.id || createCreativeLocalId('motionel'),
      meta: {
        ...(element.meta || {}),
        motionTemplateId: instance.id || null,
        generatedBy: 'caption-reel-v2',
      },
    });
  };
  const vis = (element, start, end, fromY = 36) => buildMotionVisibilityKeyframes(element, start, end, durationMs, fromY);
  add({ id: `${prefix}_bg`, type: 'shape', x: 0, y: 0, width, height, zIndex: 0, meta: { shape: 'rect', fill: background, radius: 0 } });
  add({
    id: `${prefix}_grain_overlay`,
    type: 'shape',
    x: Math.round(width * -0.04),
    y: Math.round(height * 0.02),
    width: Math.round(width * 1.1),
    height: Math.round(height * 0.96),
    opacity: 0.12,
    zIndex: 1,
    meta: { shape: 'rect', fill: 'rgba(255,255,255,0.045)', radius: 48 },
  });
  add({
    id: `${prefix}_accent_slab`,
    type: 'shape',
    x: Math.round(width * 0.68),
    y: Math.round(height * 0.065),
    width: Math.round(width * 0.25),
    height: Math.round(height * 0.28),
    rotation: 9,
    opacity: 0.78,
    zIndex: 2,
    meta: {
      shape: 'rect',
      fill: accent,
      radius: 36,
      shadow: '0 26px 80px rgba(255,77,45,0.34)',
      keyframes: [
        { id: createCreativeLocalId('kf'), atMs: 0, x: Math.round(width * 0.78), y: Math.round(height * 0.03), width: Math.round(width * 0.2), height: Math.round(height * 0.23), rotation: 18, opacity: 0, ease: 'linear' },
        { id: createCreativeLocalId('kf'), atMs: 360, x: Math.round(width * 0.68), y: Math.round(height * 0.065), width: Math.round(width * 0.25), height: Math.round(height * 0.28), rotation: 9, opacity: 0.78, ease: 'back.out(2)' },
        { id: createCreativeLocalId('kf'), atMs: durationMs, x: Math.round(width * 0.62), y: Math.round(height * 0.1), width: Math.round(width * 0.28), height: Math.round(height * 0.3), rotation: 0, opacity: 0.44, ease: 'linear' },
      ],
    },
  });
  const eyebrow = { x: safeX, y: Math.round(height * 0.07), width: Math.round(width * 0.66), height: 46, opacity: 1, rotation: 0 };
  add({ id: `${prefix}_eyebrow`, type: 'text', ...eyebrow, zIndex: 5, meta: { content: 'PROMETHEUS // MOTION SYSTEM', fontSize: 28, fontWeight: 950, fontFamily: bodyFont, color: accent3, lineHeight: 1.05, letterSpacing: 0, keyframes: vis(eyebrow, 0, durationMs - 350, 24) } });
  const title = { x: safeX, y: Math.round(height * 0.135), width: Math.round(width * 0.68), height: Math.round(height * 0.17), opacity: 1, rotation: 0 };
  add({ id: `${prefix}_title`, type: 'text', ...title, zIndex: 6, meta: { content: splitCreativeMotionCaptionLines(input.text?.title || 'Prometheus is getting motion templates', 23, 3), fontSize: 92, fontWeight: 950, fontFamily: headingFont, color: textColor, lineHeight: 0.95, letterSpacing: 0, textAlign: 'left', shadow: '0 22px 80px rgba(0,0,0,0.5)', keyframes: vis(title, 90, Math.min(durationMs, 4700), 48) } });

  const chipLabels = ['TEMPLATES', 'CAPTIONS', 'QA GATES'];
  chipLabels.forEach((label, index) => {
    const chip = {
      x: safeX + Math.round(index * width * 0.255),
      y: Math.round(height * 0.335),
      width: Math.round(width * (index === 2 ? 0.22 : 0.2)),
      height: 58,
      opacity: 1,
      rotation: index === 1 ? -1 : 0,
    };
    add({ id: `${prefix}_chip_${index + 1}_bg`, type: 'shape', ...chip, zIndex: 4, meta: { shape: 'rect', fill: index === 1 ? accent2 : panel, radius: 999, stroke: 'rgba(255,255,255,0.18)', strokeWidth: 1, keyframes: vis(chip, 480 + index * 110, durationMs - 650, 22) } });
    add({ id: `${prefix}_chip_${index + 1}_text`, type: 'text', x: chip.x + 20, y: chip.y + 14, width: chip.width - 40, height: 32, opacity: 1, rotation: chip.rotation, zIndex: 7, meta: { content: label, fontSize: 22, fontWeight: 950, fontFamily: bodyFont, color: index === 1 ? '#031018' : textColor, textAlign: 'center', lineHeight: 1, keyframes: vis({ ...chip, x: chip.x + 20, y: chip.y + 14, width: chip.width - 40, height: 32 }, 540 + index * 110, durationMs - 650, 18) } });
  });

  const captionY = Math.round(height * 0.44);
  const firstSegment = segments[0] || {};
  const secondSegment = segments[1] || {};
  const splitAt = Math.round(durationMs * 0.52);
  const captionWindows = [
    { segment: firstSegment, start: 650, end: Math.min(splitAt - 220, durationMs - 1500), color: textColor, mark: accent },
    { segment: secondSegment, start: Math.max(splitAt, 1700), end: durationMs - 1250, color: textColor, mark: accent2 },
  ].filter((item) => String(item.segment?.text || '').trim());
  captionWindows.forEach((item, index) => {
    const caption = { x: safeX, y: captionY, width: Math.round(width * 0.84), height: Math.round(height * 0.18), opacity: 1, rotation: 0 };
    add({ id: `${prefix}_caption_${index + 1}`, type: 'text', ...caption, zIndex: 7, meta: { content: splitCreativeMotionCaptionLines(item.segment.text, 26, 3), fontSize: index === 0 ? 64 : 58, fontWeight: 950, fontFamily: bodyFont, color: item.color, lineHeight: 1.04, letterSpacing: 0, textAlign: 'left', shadow: '0 20px 70px rgba(0,0,0,0.46)', keyframes: vis(caption, item.start, item.end, 52) } });
    const mark = { x: safeX, y: captionY + Math.round(height * 0.175) + (index * 28), width: Math.round(width * (index === 0 ? 0.54 : 0.46)), height: 18, opacity: 1, rotation: -1 };
    add({ id: `${prefix}_highlight_${index + 1}`, type: 'shape', ...mark, zIndex: 5, meta: { shape: 'rect', fill: item.mark, radius: 999, shadow: `0 14px 38px ${index === 0 ? 'rgba(255,77,45,0.35)' : 'rgba(22,217,255,0.32)'}`, keyframes: vis(mark, item.start + 120, item.end, 18) } });
  });

  const cardY = Math.round(height * 0.705);
  const card = { x: safeX, y: cardY, width: Math.round(width * 0.88), height: Math.round(height * 0.15), opacity: 0.96, rotation: 0 };
  add({ id: `${prefix}_card`, type: 'shape', ...card, zIndex: 3, meta: { shape: 'rect', fill: panel, radius: 34, stroke: 'rgba(255,255,255,0.18)', strokeWidth: 1, shadow: '0 28px 90px rgba(0,0,0,0.38)', keyframes: vis(card, Math.max(1200, durationMs - 3900), durationMs, 58) } });
  const support = { x: safeX + 42, y: cardY + 38, width: Math.round(width * 0.66), height: 104, opacity: 1, rotation: 0 };
  add({ id: `${prefix}_support`, type: 'text', ...support, zIndex: 8, meta: { content: splitCreativeMotionCaptionLines(supportCopy, 32, 3), fontSize: 34, fontWeight: 850, fontFamily: bodyFont, color: textColor, lineHeight: 1.08, keyframes: vis(support, Math.max(1350, durationMs - 3650), durationMs, 34) } });
  const ctaBg = { x: safeX + 42, y: cardY + 178, width: Math.round(width * 0.66), height: 82, opacity: 1, rotation: -1 };
  add({ id: `${prefix}_cta_bg`, type: 'shape', ...ctaBg, zIndex: 8, meta: { shape: 'rect', fill: accent3, radius: 999, shadow: '0 18px 48px rgba(255,228,94,0.26)', keyframes: vis(ctaBg, Math.max(1650, durationMs - 3150), durationMs, 24) } });
  const ctaText = { x: safeX + 70, y: cardY + 199, width: Math.round(width * 0.61), height: 44, opacity: 1, rotation: -1 };
  add({ id: `${prefix}_cta_text`, type: 'text', ...ctaText, zIndex: 9, meta: { content: cta, fontSize: 32, fontWeight: 950, fontFamily: bodyFont, color: '#07111F', textAlign: 'center', lineHeight: 1, keyframes: vis(ctaText, Math.max(1700, durationMs - 3070), durationMs, 18) } });
  add({ id: `${prefix}_progress_track`, type: 'shape', x: safeX, y: Math.round(height * 0.952), width: Math.round(width * 0.88), height: 16, opacity: 0.28, zIndex: 2, meta: { shape: 'rect', fill: '#FFFFFF', radius: 999 } });
  add({ id: `${prefix}_progress_fill`, type: 'shape', x: safeX, y: Math.round(height * 0.952), width: Math.round(width * 0.14), height: 16, zIndex: 4, meta: { shape: 'rect', fill: accent2, radius: 999, shadow: '0 0 34px rgba(22,217,255,0.42)', keyframes: [{ id: createCreativeLocalId('kf'), atMs: 0, x: safeX, y: Math.round(height * 0.952), width: Math.round(width * 0.08), height: 16, opacity: 1, rotation: 0, ease: 'linear' }, { id: createCreativeLocalId('kf'), atMs: durationMs, x: safeX, y: Math.round(height * 0.952), width: Math.round(width * 0.88), height: 16, opacity: 1, rotation: 0, ease: 'linear' }] } });
  return { elements: ops, width, height, durationMs, background };
}

export function buildCreativeMotionTemplateSceneElements(instance = {}) {
  const templateId = String(instance.templateId || instance.input?.templateId || '').trim().toLowerCase();
  if (templateId === 'caption-reel-v2' || templateId === 'caption-reel') return buildCaptionReelV2SceneElementsFromMotionInstance(instance);
  if (templateId === 'product-promo') {
    const text = instance.input?.text && typeof instance.input.text === 'object' ? instance.input.text : {};
    return {
      elements: buildCreativeTemplateElements('product_ad', {
        title: text.title || 'Prometheus',
      subtitle: text.subtitle || text.body || 'A polished product promo built in the Creative workspace.',
        cta: text.cta || 'Learn more',
        background: instance.input?.brand?.colors?.background || '#0f172a',
        accent: instance.input?.brand?.colors?.primary || '#ff4d2d',
        durationMs: Number(instance.durationMs || instance.input?.durationMs) || 9000,
      }, 'video'),
      width: Number(instance.input?.width) || creativeSceneDoc.width,
      height: Number(instance.input?.height) || creativeSceneDoc.height,
      durationMs: Number(instance.durationMs || instance.input?.durationMs) || creativeSceneDoc.durationMs,
      background: instance.input?.brand?.colors?.background || creativeSceneDoc.background,
    };
  }
  if (templateId === 'audio-visualizer') {
    const text = instance.input?.text && typeof instance.input.text === 'object' ? instance.input.text : {};
    return {
      elements: buildCreativeTemplateElements('audiogram', {
        title: text.title || 'Audio highlight',
        subtitle: text.subtitle || text.body || 'Waveform, captions, cover art, and progress motion.',
        cta: text.cta || 'Listen now',
        background: instance.input?.brand?.colors?.background || '#07111f',
        accent: instance.input?.brand?.colors?.accent || '#16D9FF',
        durationMs: Number(instance.durationMs || instance.input?.durationMs) || 9000,
      }, 'video'),
      width: Number(instance.input?.width) || creativeSceneDoc.width,
      height: Number(instance.input?.height) || creativeSceneDoc.height,
      durationMs: Number(instance.durationMs || instance.input?.durationMs) || creativeSceneDoc.durationMs,
      background: instance.input?.brand?.colors?.background || creativeSceneDoc.background,
    };
  }
  return { elements: [], width: Number(instance.input?.width) || creativeSceneDoc.width, height: Number(instance.input?.height) || creativeSceneDoc.height, durationMs: Number(instance.durationMs || instance.input?.durationMs) || creativeSceneDoc.durationMs, background: creativeSceneDoc.background };
}

export function applyCreativeTemplateCommand(payload = {}) {
  const template = String(payload.template || '').trim().toLowerCase();
  if (!template) throw new Error('apply_template requires template.');
  const mode = normalizeCreativeMode(window.currentCreativeMode);
    const built = buildCreativeTemplateElements(template, payload, mode);
    const replace = payload.replace !== false;
    const base = replace
      ? createSceneDocument({ width: built.width, height: built.height, background: built.background, durationMs: built.durationMs, frameRate: mode === 'video' ? 60 : creativeSceneDoc.frameRate })
      : creativeSceneDoc;
  const nextDoc = executeSceneGraphOps(base, built.elements);
  commitCreativeCommandDoc(nextDoc, { selectedId: nextDoc.elements[nextDoc.elements.length - 1]?.id || null });
  if (mode === 'video') setCreativeTimelinePosition(0, { render: false, persist: false });
  return { template, replace, width: nextDoc.width, height: nextDoc.height, elements: nextDoc.elements.length };
}

function buildVisibilityKeyframes(element, startMs, endMs, durationMs) {
  const base = { x: element.x, y: element.y, width: element.width, height: element.height, rotation: element.rotation };
  const safeStart = Math.max(0, Number(startMs) || 0);
  const safeEnd = Math.max(safeStart + 100, Number(endMs) || safeStart + 1000);
  const fade = Math.min(160, Math.max(40, Math.round((safeEnd - safeStart) / 8)));
  return [
    { id: createCreativeLocalId('kf'), atMs: 0, ...base, opacity: 0, ease: 'linear' },
    { id: createCreativeLocalId('kf'), atMs: safeStart, ...base, opacity: 0, ease: 'linear' },
    { id: createCreativeLocalId('kf'), atMs: Math.min(safeEnd, safeStart + fade), ...base, opacity: element.opacity ?? 1, ease: 'power2.out' },
    { id: createCreativeLocalId('kf'), atMs: Math.max(safeStart, safeEnd - fade), ...base, opacity: element.opacity ?? 1, ease: 'linear' },
    { id: createCreativeLocalId('kf'), atMs: safeEnd, ...base, opacity: 0, ease: 'power2.in' },
    { id: createCreativeLocalId('kf'), atMs: Math.max(safeEnd, durationMs), ...base, opacity: 0, ease: 'linear' },
  ];
}

export function applyCreativeTimelineCommand(payload = {}) {
  if (normalizeCreativeMode(window.currentCreativeMode) !== 'video') throw new Error('creative_timeline is only available in Video mode.');
  const action = String(payload.action || '').trim().toLowerCase();
  if (['composition_undo', 'composition_redo', 'composition_history'].includes(action)) return compositionHistoryAction(action.slice('composition_'.length));
  const durationMs = getCreativeTimelineDurationMs();
  if (action === 'set_duration') {
    const nextDuration = Math.max(1000, Number(payload.durationMs) || durationMs);
    const nextDoc = createSceneDocument({ ...creativeSceneDoc, durationMs: nextDuration });
    commitCreativeCommandDoc(nextDoc, { selectedId: creativeSelectedId });
    setCreativeTimelinePosition(Math.min(creativeTimelineMs, nextDuration), { render: false, persist: false });
    return { action, durationMs: nextDuration };
  }
  if (action === 'set_playhead') {
    const store = window.prometheusCreativeEditor?.store;
    const atMs = snapCreativeTimelineMs(Number(payload.atMs) || 0, store?.getState?.().durationMs || durationMs);
    setCreativeTimelinePosition(atMs, { render: true, persist: true, forceSeek: true });
    store?.setState({ timeMs: atMs, playing: false });
    return { action, atMs };
  }
  if (action === 'caption') {
    const text = String(payload.text || '').trim();
    if (!text) throw new Error('caption requires text.');
    const startMs = Math.max(0, Number(payload.startMs ?? payload.atMs ?? creativeTimelineMs) || 0);
    const endMs = startMs + Math.max(1, Number(payload.clipDurationMs ?? payload.durationMs) || 2200);
    const caption = { id: compositionId('caption'), text, startMs, endMs };
    const editor = window.prometheusCreativeEditor;
    const doc = editor?.getScene?.() || creativeSceneDoc;
    const captions = [...(doc.captions || doc.subtitles || []), caption];
    const patch = {durationMs: Math.max(durationMs, endMs), captions, subtitles: captions};
    if (editor?.applySceneEdit) editor.applySceneEdit({op:'set-scene',patch}, {refreshCaptions:true});
    else commitCreativeCommandDoc({ ...doc, ...patch });
    if (!(editor?.getScene?.() || creativeSceneDoc)?.captions?.some(c => c.id === caption.id)) throw new Error('Caption was not applied to the active editor.');
    return { action, captionId: caption.id, text, startMs, endMs };
  }
  const ids = getCreativeCommandTargetIds(payload);
  if (!ids.length) throw new Error(`${action || 'timeline'} needs target ids or a selected element.`);
  if (action === 'trim_visibility' || action === 'sequence') {
    const startMs = Math.max(0, Number(payload.startMs ?? payload.atMs) || 0);
    const clipDurationMs = Math.max(300, Number(payload.clipDurationMs || payload.durationMs) || 1800);
    const gapMs = Math.max(0, Number(payload.gapMs) || 160);
    let nextDuration = durationMs;
    const nextElements = creativeSceneDoc.elements.map((element) => {
      if (!ids.includes(element.id)) return element;
      const index = action === 'sequence' ? ids.indexOf(element.id) : 0;
      const clipStart = startMs + (index * (clipDurationMs + gapMs));
      const clipEnd = clipStart + clipDurationMs;
      nextDuration = Math.max(nextDuration, clipEnd + 400);
      return {
        ...element,
        meta: {
          ...(element.meta || {}),
          keyframes: buildVisibilityKeyframes(element, clipStart, clipEnd, nextDuration),
          timelineStartMs: clipStart,
          timelineDurationMs: clipDurationMs,
        },
      };
    });
    commitCreativeCommandDoc({ ...creativeSceneDoc, durationMs: nextDuration, elements: nextElements }, { selectedId: ids[ids.length - 1] });
    return { action, ids, startMs, clipDurationMs, gapMs, durationMs: nextDuration };
  }
  if (action === 'stagger_animations') {
    const preset = String(payload.preset || 'fade_slide_up').trim();
    const startMs = Math.max(0, Number(payload.startMs ?? payload.atMs) || creativeTimelineMs || 0);
    const gapMs = Math.max(0, Number(payload.gapMs) || 180);
    const clipDurationMs = Math.max(100, Number(payload.clipDurationMs || payload.durationMs) || 520);
    const ops = ids.map((id, index) => ({ op: 'add-animation-preset', id, preset, startMs: startMs + (index * gapMs), durationMs: clipDurationMs }));
    const nextDoc = executeSceneGraphOps(creativeSceneDoc, ops);
    commitCreativeCommandDoc(nextDoc, { selectedId: ids[ids.length - 1] });
    return { action, ids, preset, startMs, gapMs, animationDurationMs: clipDurationMs };
  }
  throw new Error(`Unknown timeline action: ${action}`);
}

export async function handleCreativeCommandMessage(message) {
  await ensureCreativeFeatureRuntime();
  const module = creativeWorkspaceRuntimeModule || await loadCreativeWorkspaceRuntime();
  return module.handleCreativeCommandMessage(creativeWorkspaceRuntimeContext, message);
}
