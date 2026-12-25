// Scene inspection, frame traces and quality report.
import {
  creativeSceneDoc, creativeSelectedId, creativeTimelineMs, ensureCreativeSceneForMode, formatCreativeTimelineTime,
  getCreativeAudioTrackConfig, getSelectedCreativeElement, hasCreativeAudioTrack, isStructuredCreativeMode,
} from './scene-state.js';
import {
  buildSceneSelectionContext, buildTextFontSpec, createSceneDocument, getCreativePatchInstruction, measureTextBlock,
  resolveElementAtTime, validateCreativeSceneLayout,
} from './scene-graph.js';
import { normalizeCreativeMode } from './mode.js';
import { activeCanvasTabId, canvasTabs } from '../canvas/editor.js';
import { getBrowserCanvasState, isBrowserDesignMode } from '../browser/session.js';
import { cloneBrowserDesignSelection } from '../design/browser-design.js';
import { canvasWorkspaceTree } from '../canvas/workspace-files.js';
import { creativeHtmlMotionClip, normalizeCreativeHtmlMotionClip } from './html-motion-clips.js';
import { creativeAssetsState, creativeLibrariesState, getActiveCreativeLibraryIds } from './library.js';
import { designMultiSelectedElements, designSelectedElementContext } from '../design/design-popovers.js';
import { creativeHtmlMotionSelectedElementContext } from './html-motion-editor.js';
import { flattenCanvasWorkspaceFiles } from '../canvas/paths.js';
import { getDesignPatchInstruction } from '../design/design-sources.js';

export function buildCreativeSceneCallerContext() {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  if (isBrowserDesignMode()) {
    const state = getBrowserCanvasState();
    const selected = cloneBrowserDesignSelection(state.selectedElement);
    const selections = Array.isArray(state.browserDesignSelections) ? state.browserDesignSelections.map(cloneBrowserDesignSelection).filter(Boolean) : [];
    return [
      '[BROWSER_DESIGN_SURFACE]',
      `browser_url: ${state.url || 'unknown'}`,
      `browser_title: ${state.title || 'unknown'}`,
      `browser_profile: ${state.profileLabel || state.browserTarget || state.profileKind || 'browser gateway'}`,
      selected ? `[BROWSER_DESIGN_SELECTION]\n${JSON.stringify(selected).slice(0, 4200)}` : '',
      selections.length ? `[BROWSER_DESIGN_MULTI_SELECTION]\n${JSON.stringify(selections).slice(0, 12000)}` : '',
      selected ? 'Use the selected live browser element as the primary focus. Explain the change or edit the source if this is a local project; for external pages, describe the limitation and provide the exact DOM/CSS guidance.' : '',
    ].filter(Boolean).join('\n');
  }
  if (mode === 'design') {
    const tab = canvasTabs.find((candidate) => candidate.id === activeCanvasTabId) || null;
    const projectFiles = flattenCanvasWorkspaceFiles(canvasWorkspaceTree).slice(0, 24);
    return [
      `[DESIGN_SURFACE]`,
      tab ? `active_file: ${tab.diskPath || tab.name}` : '',
      tab?.diskPath ? `workspace_path: ${tab.diskPath}` : '',
      tab ? `preview_mode: ${tab.mode || 'preview'}` : '',
      projectFiles.length ? `project_files:\n${projectFiles.map((filePath) => `- ${filePath}`).join('\n')}` : '',
      designSelectedElementContext ? `[DESIGN_SELECTION]\n${JSON.stringify(designSelectedElementContext).slice(0, 2600)}` : '',
      designSelectedElementContext?.sourceAnchor?.file
        ? `Source anchor: ${designSelectedElementContext.sourceAnchor.file}${designSelectedElementContext.sourceAnchor.line ? `:${designSelectedElementContext.sourceAnchor.line}:${designSelectedElementContext.sourceAnchor.column || 1}` : ''}. Start there, then verify the surrounding source before editing.`
        : '',
      designSelectedElementContext?.sourceCandidates?.length
        ? `Verified source candidates:\n${designSelectedElementContext.sourceCandidates.slice(0, 6).map((candidate) => `- ${candidate.file}:${candidate.line}:${candidate.column} (${candidate.matchedBy}, ${candidate.confidence})${candidate.preview ? ` — ${candidate.preview}` : ''}`).join('\n')}`
        : '',
      designSelectedElementContext ? 'Use the selected preview element as the primary focus. Read and edit the live project files already open in the canvas; do not only describe code changes.' : '',
      designMultiSelectedElements.length ? `[DESIGN_MULTI_SELECTION]\n${JSON.stringify(designMultiSelectedElements.map((entry) => entry.context)).slice(0, 12000)}` : '',
      designMultiSelectedElements.length ? `The user has attached ${designMultiSelectedElements.length} preview element${designMultiSelectedElements.length === 1 ? '' : 's'} for multi-edit. Apply the requested change across ALL of them by editing the corresponding source files.` : '',
      getDesignPatchInstruction(),
    ].filter(Boolean).join('\n');
  }
  if (!isStructuredCreativeMode(mode)) return '';
  ensureCreativeSceneForMode(mode);
  const selected = getSelectedCreativeElement();
  const selectionCtx = selected ? buildSceneSelectionContext(creativeSceneDoc, selected.id) : null;
  const enabledLibraryLabels = (Array.isArray(creativeLibrariesState.libraries) ? creativeLibrariesState.libraries : [])
    .filter((pack) => pack?.enabled === true)
    .map((pack) => pack?.label || pack?.id)
    .filter(Boolean)
    .join(', ');
  const elementSummary = creativeSceneDoc.elements.slice(0, 12).map((element) => {
    const label = element.type === 'hyperframes'
      ? (element.meta?.compositionId || element.meta?.catalogId || 'HyperFrames composition')
      : element.meta?.content || element.meta?.iconName || element.meta?.shape || element.type;
    const keyframeCount = Array.isArray(element.meta?.keyframes) ? element.meta.keyframes.length : 0;
    const hfMeta = element.type === 'hyperframes'
      ? ` · HyperFrames ${element.meta?.advancedBlock ? 'advanced' : 'editable'} · ${Math.max(0, Number(element.meta?.durationMs) || 0)}ms`
      : '';
    return `- [${element.id}] ${element.type} @ (${element.x}, ${element.y}) ${element.width}x${element.height}${hfMeta}${keyframeCount ? ` · keyframes ${keyframeCount}` : ''} :: ${String(label).slice(0, 80)}`;
  }).join('\n');
  return [
    `[CREATIVE_SCENE]`,
    `mode: ${mode}`,
    creativeSceneDoc.elements.some((element) => element.type === 'hyperframes') ? 'HyperFrames clip mode is active: prefer hyperframes_* tools for source-backed edits, lint, QA, and export. Use HTML Motion tools only for legacy clips or explicit fallback.' : '',
    creativeHtmlMotionClip ? `activeHtmlMotionClip: ${creativeHtmlMotionClip.path || creativeHtmlMotionClip.title || 'yes'}` : '',
    creativeHtmlMotionClip ? 'Legacy HTML Motion clip mode is active: for edits, first call creative_read_html_motion_clip, then creative_patch_html_motion_clip with the smallest safe ops. Only recreate with creative_create_html_motion_clip when the user asks for a rebuild. QA/export with creative_render_html_motion_snapshot and creative_export_html_motion_clip.' : '',
    `canvas: ${creativeSceneDoc.width}x${creativeSceneDoc.height}`,
    `background: ${creativeSceneDoc.background || '#ffffff'}`,
    `durationMs: ${Math.max(1000, Number(creativeSceneDoc.durationMs) || 12000)}`,
    `frameRate: ${Math.max(1, Number(creativeSceneDoc.frameRate) || 60)}`,
    `playheadMs: ${creativeTimelineMs}`,
    `elements: ${creativeSceneDoc.elements.length}`,
    `enabledLibraries: ${getActiveCreativeLibraryIds().join(', ')}`,
    enabledLibraryLabels ? `enabledLibraryLabels: ${enabledLibraryLabels}` : '',
    elementSummary ? `scene_elements:\n${elementSummary}` : '',
    selectionCtx ? `[CREATIVE_SELECTION]\n${JSON.stringify(selectionCtx).slice(0, 2400)}` : '',
    creativeHtmlMotionSelectedElementContext ? `[HTML_MOTION_SELECTION]\n${JSON.stringify(creativeHtmlMotionSelectedElementContext).slice(0, 5200)}` : '',
    creativeHtmlMotionSelectedElementContext ? 'Use the selected HTML motion element as the primary focus. Prefer creative_read_html_motion_clip followed by focused creative_patch_html_motion_clip operations targeting the selector, role, nearby HTML snippet, timing attributes, or stable region markers. Do not rebuild the whole clip unless the user explicitly asks for a full rebuild.' : '',
    getCreativePatchInstruction(mode),
  ].filter(Boolean).join('\n');
}

export function summarizeCreativeSceneForCommand() {
  const doc = creativeSceneDoc || createSceneDocument();
  const elements = Array.isArray(doc.elements) ? doc.elements : [];
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  const validation = validateCreativeSceneLayout(doc, { mode });
  return {
    mode,
    width: Number(doc.width) || 0,
    height: Number(doc.height) || 0,
    background: doc.background || '',
    durationMs: Math.max(1000, Number(doc.durationMs) || 12000),
    frameRate: Math.max(1, Number(doc.frameRate) || 60),
    playheadMs: creativeTimelineMs || 0,
    selectedId: creativeSelectedId || null,
    elementCount: elements.length,
    htmlMotionClip: normalizeCreativeHtmlMotionClip(creativeHtmlMotionClip),
    elements: elements.slice(0, 24).map((element) => ({
      id: element.id,
      type: element.type,
      x: element.x,
      y: element.y,
      width: element.width,
      height: element.height,
      rotation: element.rotation,
      opacity: element.opacity,
      zIndex: element.zIndex,
      label: element.type === 'hyperframes'
        ? (element.meta?.compositionId || element.meta?.catalogId || 'HyperFrames composition')
        : element.meta?.content || element.meta?.iconName || element.meta?.shape || element.meta?.src || element.type,
      keyframes: Array.isArray(element.meta?.keyframes) ? element.meta.keyframes.length : 0,
    })),
    validation,
  };
}

export function hashCreativeObject(value) {
  const text = JSON.stringify(value || {});
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function getCreativeElementTiming(element = {}) {
  const keyframes = Array.isArray(element.meta?.keyframes) ? element.meta.keyframes : [];
  const keyTimes = keyframes
    .map((keyframe) => Number(keyframe?.atMs))
    .filter((value) => Number.isFinite(value));
  const timelineStartMs = Number.isFinite(Number(element.meta?.timelineStartMs)) ? Number(element.meta.timelineStartMs) : null;
  const timelineDurationMs = Number.isFinite(Number(element.meta?.timelineDurationMs)) ? Number(element.meta.timelineDurationMs) : null;
  const startMs = timelineStartMs ?? (keyTimes.length ? Math.min(...keyTimes) : 0);
  const endMs = timelineDurationMs !== null
    ? startMs + timelineDurationMs
    : (keyTimes.length ? Math.max(...keyTimes) : Math.max(1000, Number(creativeSceneDoc?.durationMs) || 12000));
  return {
    startMs,
    endMs,
    durationMs: Math.max(0, endMs - startMs),
    keyframeCount: keyframes.length,
    keyframeTimes: keyTimes.slice(0, 24),
    timelineStartMs,
    timelineDurationMs,
  };
}

export function getCreativeElementInventory(options = {}) {
  const includeHidden = options.includeHidden !== false;
  const doc = creativeSceneDoc || createSceneDocument();
  const elements = Array.isArray(doc.elements) ? doc.elements : [];
  return elements
    .filter((element) => includeHidden || (element.visible !== false && Number(element.opacity) !== 0))
    .map((element, index) => {
      const timing = getCreativeElementTiming(element);
      return {
        index,
        id: element.id,
        type: element.type,
        label: element.meta?.content || element.meta?.iconName || element.meta?.source || element.meta?.shape || element.type,
        text: element.type === 'text' ? String(element.meta?.content || '') : '',
        source: element.meta?.source || element.meta?.src || '',
        iconName: element.meta?.iconName || '',
        parentId: element.parentId || element.groupId || element.meta?.parentId || null,
        templateId: element.meta?.templateId || element.meta?.motionTemplateId || element.templateId || null,
        templateInstanceId: element.meta?.templateInstanceId || element.meta?.motionTemplateInstanceId || null,
        visible: element.visible !== false,
        locked: element.locked === true,
        x: element.x,
        y: element.y,
        width: element.width,
        height: element.height,
        rotation: element.rotation,
        opacity: element.opacity,
        zIndex: element.zIndex,
        timing,
        animationIds: Array.isArray(element.meta?.animations) ? element.meta.animations.map((entry) => entry?.preset || entry?.id).filter(Boolean) : [],
        keyframes: Array.isArray(element.meta?.keyframes) ? element.meta.keyframes.slice(0, 12) : [],
      };
    });
}

export function getCreativeFrameTraceAt(atMs) {
  const doc = creativeSceneDoc || createSceneDocument();
  const width = Math.max(1, Number(doc.width) || 1080);
  const height = Math.max(1, Number(doc.height) || 1080);
  const currentMs = Math.max(0, Number(atMs) || 0);
  const elements = (Array.isArray(doc.elements) ? doc.elements : [])
    .map((element, index) => {
      const rendered = resolveElementAtTime(element, currentMs) || element;
      const timing = getCreativeElementTiming(element);
      const bounds = {
        left: Number(rendered.x) || 0,
        top: Number(rendered.y) || 0,
        right: (Number(rendered.x) || 0) + (Number(rendered.width) || 0),
        bottom: (Number(rendered.y) || 0) + (Number(rendered.height) || 0),
      };
      const intersectsCanvas = bounds.right > 0 && bounds.bottom > 0 && bounds.left < width && bounds.top < height;
      const visible = rendered.visible !== false && Number(rendered.opacity ?? 1) > 0.001;
      const withinTiming = currentMs >= timing.startMs && currentMs <= Math.max(timing.startMs, timing.endMs);
      return {
        index,
        id: element.id,
        type: element.type,
        label: element.meta?.content || element.meta?.iconName || element.meta?.source || element.meta?.shape || element.type,
        active: visible && intersectsCanvas && withinTiming,
        visible,
        intersectsCanvas,
        withinTiming,
        zIndex: Number(rendered.zIndex) || 0,
        opacity: rendered.opacity,
        x: rendered.x,
        y: rendered.y,
        width: rendered.width,
        height: rendered.height,
        rotation: rendered.rotation,
        timing,
        sourceTemplate: element.meta?.templateId || element.meta?.motionTemplateId || element.meta?.templateInstanceId || null,
      };
    })
    .sort((a, b) => (a.zIndex - b.zIndex) || (a.index - b.index));
  return {
    atMs: currentMs,
    canvas: { width, height, durationMs: doc.durationMs, frameRate: doc.frameRate },
    activeCount: elements.filter((element) => element.active).length,
    elements,
  };
}

export function diffCreativeFrameTraces(leftTrace, rightTrace) {
  const leftById = new Map((leftTrace?.elements || []).map((element) => [element.id, element]));
  const rightById = new Map((rightTrace?.elements || []).map((element) => [element.id, element]));
  const ids = new Set([...leftById.keys(), ...rightById.keys()]);
  const changed = [];
  ids.forEach((id) => {
    const left = leftById.get(id);
    const right = rightById.get(id);
    if (!left || !right) {
      changed.push({ id, change: left ? 'removed' : 'added', left: left || null, right: right || null });
      return;
    }
    const keys = ['active', 'visible', 'intersectsCanvas', 'withinTiming', 'x', 'y', 'width', 'height', 'rotation', 'opacity', 'zIndex'];
    const deltas = {};
    keys.forEach((key) => {
      if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) deltas[key] = { from: left[key], to: right[key] };
    });
    if (Object.keys(deltas).length) changed.push({ id, type: right.type, label: right.label, change: 'changed', deltas });
  });
  return changed;
}

export function getCreativeElementBounds(element = {}) {
  const left = Number(element.x) || 0;
  const top = Number(element.y) || 0;
  const width = Math.max(0, Number(element.width) || 0);
  const height = Math.max(0, Number(element.height) || 0);
  return { left, top, right: left + width, bottom: top + height, width, height, area: width * height };
}

export function getCreativeOverlapDetails(options = {}) {
  const threshold = Math.max(0, Number(options.threshold ?? 0.02) || 0.02);
  const atMs = Number.isFinite(Number(options.atMs)) ? Number(options.atMs) : creativeTimelineMs;
  const elements = (Array.isArray(creativeSceneDoc?.elements) ? creativeSceneDoc.elements : [])
    .map((element) => (normalizeCreativeMode(window.currentCreativeMode) === 'video' ? (resolveElementAtTime(element, atMs) || element) : element))
    .filter((element) => element && element.visible !== false && Number(element.opacity ?? 1) > 0.001);
  const overlaps = [];
  for (let i = 0; i < elements.length; i += 1) {
    for (let j = i + 1; j < elements.length; j += 1) {
      const a = elements[i];
      const b = elements[j];
      const ab = getCreativeElementBounds(a);
      const bb = getCreativeElementBounds(b);
      const width = Math.max(0, Math.min(ab.right, bb.right) - Math.max(ab.left, bb.left));
      const height = Math.max(0, Math.min(ab.bottom, bb.bottom) - Math.max(ab.top, bb.top));
      const area = width * height;
      if (!area) continue;
      const smallerArea = Math.max(1, Math.min(ab.area || 0, bb.area || 0));
      const ratio = area / smallerArea;
      if (ratio < threshold) continue;
      overlaps.push({
        ids: [a.id, b.id],
        types: [a.type, b.type],
        labels: [
          a.meta?.content || a.meta?.iconName || a.meta?.source || a.type,
          b.meta?.content || b.meta?.iconName || b.meta?.source || b.type,
        ],
        area: Math.round(area),
        overlapRatio: Number(ratio.toFixed(3)),
        bounds: {
          left: Math.round(Math.max(ab.left, bb.left)),
          top: Math.round(Math.max(ab.top, bb.top)),
          right: Math.round(Math.min(ab.right, bb.right)),
          bottom: Math.round(Math.min(ab.bottom, bb.bottom)),
          width: Math.round(width),
          height: Math.round(height),
        },
        severity: (a.type === 'text' || b.type === 'text') && ratio >= 0.08 ? 'error' : (ratio >= 0.22 ? 'warn' : 'info'),
      });
    }
  }
  return overlaps.sort((a, b) => b.overlapRatio - a.overlapRatio);
}

export function getCreativeTextOverflowDetails() {
  const elements = Array.isArray(creativeSceneDoc?.elements) ? creativeSceneDoc.elements : [];
  return elements
    .filter((element) => element?.type === 'text' && element.visible !== false && Number(element.opacity ?? 1) > 0.001)
    .map((element) => {
      const content = String(element.meta?.content || '');
      const measurement = measureTextBlock(content, buildTextFontSpec(element.meta), element.width, element.meta?.lineHeight || 1.2, {
        fontSize: element.meta?.fontSize,
        fontWeight: element.meta?.fontWeight,
        fontFamily: element.meta?.fontFamily,
        fontStyle: element.meta?.fontStyle,
      });
      const measuredHeight = Math.round(Number(measurement.height) || 0);
      const measuredWidth = Math.round(Number(measurement.width) || Math.min(Number(element.width) || 0, Math.max(0, content.length * Number(element.meta?.fontSize || 24) * 0.55)));
      const boxWidth = Math.max(0, Number(element.width) || 0);
      const boxHeight = Math.max(0, Number(element.height) || 0);
      const verticalOverflow = measuredHeight > boxHeight + Math.max(4, Number(element.meta?.fontSize || 24) * 0.25);
      const longestWord = content.split(/\s+/).reduce((longest, word) => Math.max(longest, word.length), 0);
      const longWordRisk = longestWord > 16 && boxWidth < Number(element.meta?.fontSize || 24) * 9;
      const brokenLineRisk = content.split('\n').some((line) => line.length <= 2 && content.length > 18)
        || /\b[A-Za-z]{3,}\s*\n\s*[A-Za-z]{1,2}\b|\b[A-Za-z]{1,2}\s*\n\s*[A-Za-z]{3,}\b/.test(content);
      return {
        id: element.id,
        text: content,
        box: { width: boxWidth, height: boxHeight },
        measured: { width: measuredWidth, height: measuredHeight, lineCount: measurement.lineCount || null },
        overflow: verticalOverflow || longWordRisk || brokenLineRisk,
        verticalOverflow,
        longWordRisk,
        brokenLineRisk,
      };
    });
}

function parseCreativeHexColor(value) {
  const raw = String(value || '').trim();
  const hex = raw.match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
  if (!hex) return null;
  const full = hex.length === 3 ? hex.split('').map((part) => `${part}${part}`).join('') : hex;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
    raw: `#${full.toUpperCase()}`,
  };
}

function getCreativeRelativeLuminance(color) {
  const channel = (value) => {
    const normalized = Math.max(0, Math.min(255, Number(value) || 0)) / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return (0.2126 * channel(color.r)) + (0.7152 * channel(color.g)) + (0.0722 * channel(color.b));
}

function getCreativeContrastRatio(a, b) {
  const l1 = getCreativeRelativeLuminance(a);
  const l2 = getCreativeRelativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function inferCreativeElementBackgroundColor(element) {
  const doc = creativeSceneDoc || createSceneDocument();
  const target = getCreativeElementBounds(element);
  const centerX = target.left + (target.width / 2);
  const centerY = target.top + (target.height / 2);
  const below = (Array.isArray(doc.elements) ? doc.elements : [])
    .filter((candidate) => candidate && candidate.id !== element.id && candidate.visible !== false && Number(candidate.opacity ?? 1) > 0.001)
    .filter((candidate) => Number(candidate.zIndex || 0) < Number(element.zIndex || 0))
    .sort((a, b) => Number(b.zIndex || 0) - Number(a.zIndex || 0));
  for (const candidate of below) {
    const bounds = getCreativeElementBounds(candidate);
    if (centerX < bounds.left || centerX > bounds.right || centerY < bounds.top || centerY > bounds.bottom) continue;
    const color = parseCreativeHexColor(candidate.meta?.fill || candidate.meta?.color || candidate.meta?.background || candidate.meta?.backgroundColor);
    if (color) return color;
  }
  return parseCreativeHexColor(doc.background) || parseCreativeHexColor('#ffffff');
}

export function getCreativeContrastDetails() {
  const elements = Array.isArray(creativeSceneDoc?.elements) ? creativeSceneDoc.elements : [];
  return elements
    .filter((element) => element?.type === 'text' && element.visible !== false && Number(element.opacity ?? 1) > 0.001)
    .map((element) => {
      const foreground = parseCreativeHexColor(element.meta?.color || element.meta?.fill || '#000000');
      const background = inferCreativeElementBackgroundColor(element);
      if (!foreground || !background) {
        return {
          id: element.id,
          text: String(element.meta?.content || ''),
          foreground: foreground?.raw || String(element.meta?.color || element.meta?.fill || ''),
          background: background?.raw || '',
          ratio: null,
          passesAA: null,
          warning: 'Could not determine simple solid foreground/background contrast.',
        };
      }
      const ratio = getCreativeContrastRatio(foreground, background);
      const fontSize = Number(element.meta?.fontSize) || 24;
      const fontWeight = Number(element.meta?.fontWeight) || 400;
      const largeText = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      const threshold = largeText ? 3 : 4.5;
      return {
        id: element.id,
        text: String(element.meta?.content || ''),
        foreground: foreground.raw,
        background: background.raw,
        ratio: Number(ratio.toFixed(2)),
        threshold,
        passesAA: ratio >= threshold,
        largeText,
      };
    });
}

export function detectCreativeEmptyRegions(options = {}) {
  const doc = creativeSceneDoc || createSceneDocument();
  const width = Math.max(1, Number(doc.width) || 1080);
  const height = Math.max(1, Number(doc.height) || 1080);
  const cols = Math.max(4, Math.min(16, Number(options.cols) || 6));
  const rows = Math.max(4, Math.min(16, Number(options.rows) || 8));
  const minAreaRatio = Math.max(0, Math.min(1, Number(options.minAreaRatio) || 0.06));
  const elements = (Array.isArray(doc.elements) ? doc.elements : [])
    .filter((element) => element && element.visible !== false && Number(element.opacity ?? 1) > 0.02)
    .filter((element) => !['background'].includes(String(element.meta?.role || '').toLowerCase()));
  const emptyCells = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const bounds = {
        left: (col / cols) * width,
        top: (row / rows) * height,
        right: ((col + 1) / cols) * width,
        bottom: ((row + 1) / rows) * height,
      };
      const occupied = elements.some((element) => {
        const eb = getCreativeElementBounds(element);
        const overlap = Math.max(0, Math.min(bounds.right, eb.right) - Math.max(bounds.left, eb.left))
          * Math.max(0, Math.min(bounds.bottom, eb.bottom) - Math.max(bounds.top, eb.top));
        return overlap > ((bounds.right - bounds.left) * (bounds.bottom - bounds.top) * 0.08);
      });
      if (!occupied) emptyCells.push({ row, col, bounds });
    }
  }
  const regions = emptyCells
    .map((cell) => ({
      grid: { row: cell.row, col: cell.col },
      bounds: {
        left: Math.round(cell.bounds.left),
        top: Math.round(cell.bounds.top),
        right: Math.round(cell.bounds.right),
        bottom: Math.round(cell.bounds.bottom),
        width: Math.round(cell.bounds.right - cell.bounds.left),
        height: Math.round(cell.bounds.bottom - cell.bounds.top),
      },
      areaRatio: Number((((cell.bounds.right - cell.bounds.left) * (cell.bounds.bottom - cell.bounds.top)) / (width * height)).toFixed(3)),
    }))
    .filter((region) => region.areaRatio >= minAreaRatio);
  return {
    grid: { rows, cols },
    emptyCellCount: emptyCells.length,
    emptyRatio: Number((emptyCells.length / Math.max(1, rows * cols)).toFixed(3)),
    regions: regions.slice(0, 40),
  };
}

export function checkCreativeKeyframes() {
  const durationMs = Math.max(1000, Number(creativeSceneDoc?.durationMs) || 12000);
  const elements = Array.isArray(creativeSceneDoc?.elements) ? creativeSceneDoc.elements : [];
  const details = elements.map((element) => {
    const keyframes = Array.isArray(element.meta?.keyframes) ? element.meta.keyframes : [];
    const sorted = keyframes.slice().sort((a, b) => (Number(a?.atMs) || 0) - (Number(b?.atMs) || 0));
    const warnings = [];
    const times = sorted.map((keyframe) => Number(keyframe?.atMs)).filter((value) => Number.isFinite(value));
    if (times.some((time) => time < 0 || time > durationMs)) warnings.push('keyframe_outside_scene_duration');
    if (new Set(times).size !== times.length) warnings.push('duplicate_keyframe_times');
    if (keyframes.length === 1) warnings.push('single_keyframe_has_no_motion');
    if (keyframes.length >= 2) {
      const first = sorted[0] || {};
      const last = sorted[sorted.length - 1] || {};
      const motionKeys = ['x', 'y', 'width', 'height', 'rotation', 'opacity'];
      const changed = motionKeys.some((key) => JSON.stringify(first[key]) !== JSON.stringify(last[key]));
      if (!changed) warnings.push('keyframes_do_not_change_visible_properties');
    }
    return {
      id: element.id,
      type: element.type,
      label: element.meta?.content || element.meta?.iconName || element.meta?.source || element.type,
      keyframeCount: keyframes.length,
      keyframeTimes: times,
      warnings,
    };
  });
  return {
    durationMs,
    animatedCount: details.filter((entry) => entry.keyframeCount >= 2).length,
    issueCount: details.reduce((sum, entry) => sum + entry.warnings.length, 0),
    elements: details,
  };
}

export function checkCreativeCaptionTiming() {
  const durationMs = Math.max(1000, Number(creativeSceneDoc?.durationMs) || 12000);
  const captionElements = getCreativeElementInventory({ includeHidden: false })
    .filter((element) => element.type === 'text')
    .map((element) => ({
      id: element.id,
      text: element.text,
      startMs: Math.max(0, Number(element.timing?.startMs) || 0),
      endMs: Math.min(durationMs, Math.max(Number(element.timing?.endMs) || durationMs, Number(element.timing?.startMs) || 0)),
      durationMs: Math.max(0, Number(element.timing?.durationMs) || durationMs),
    }))
    .sort((a, b) => a.startMs - b.startMs);
  const issues = [];
  captionElements.forEach((caption, index) => {
    if (caption.durationMs < 700) issues.push({ code: 'caption_too_short', id: caption.id, durationMs: caption.durationMs });
    if (caption.text.length > 90 && caption.durationMs < 1800) issues.push({ code: 'dense_caption_timing', id: caption.id, chars: caption.text.length, durationMs: caption.durationMs });
    const next = captionElements[index + 1];
    if (next && caption.endMs > next.startMs) issues.push({ code: 'caption_overlap', ids: [caption.id, next.id], overlapMs: caption.endMs - next.startMs });
  });
  return {
    durationMs,
    captionCount: captionElements.length,
    captions: captionElements,
    issues,
    ok: issues.length === 0,
  };
}

export function checkCreativeAudioSync() {
  const durationMs = Math.max(1000, Number(creativeSceneDoc?.durationMs) || 12000);
  const audioTrack = getCreativeAudioTrackConfig();
  const hasAudio = hasCreativeAudioTrack();
  const issues = [];
  if (!hasAudio) issues.push({ code: 'no_audio_track', severity: 'info', message: 'No audio track is attached.' });
  const audioStart = Math.max(0, Number(audioTrack.startMs) || 0);
  const audioDuration = Math.max(0, Number(audioTrack.durationMs) || 0);
  const audioEnd = audioDuration ? audioStart + audioDuration : 0;
  if (hasAudio && audioEnd && audioEnd < durationMs - 300) issues.push({ code: 'audio_ends_before_scene', severity: 'warn', audioEndMs: audioEnd, durationMs });
  if (hasAudio && audioStart > 300) issues.push({ code: 'audio_starts_late', severity: 'warn', audioStartMs: audioStart });
  if (hasAudio && audioTrack.muted) issues.push({ code: 'audio_muted', severity: 'warn' });
  const captionTiming = checkCreativeCaptionTiming();
  if (hasAudio && captionTiming.captionCount && !audioDuration) issues.push({ code: 'caption_audio_duration_unknown', severity: 'info' });
  return {
    ok: !issues.some((issue) => issue.severity === 'warn' || issue.severity === 'error'),
    durationMs,
    hasAudio,
    audioTrack,
    audioWindow: hasAudio ? { startMs: audioStart, endMs: audioEnd || null, durationMs: audioDuration || null } : null,
    captionSummary: { captionCount: captionTiming.captionCount, issueCount: captionTiming.issues.length },
    issues,
  };
}

export function buildCreativeQualityReport(options = {}) {
  const mode = normalizeCreativeMode(window.currentCreativeMode);
  const doc = creativeSceneDoc || createSceneDocument();
  const durationMs = Math.max(1000, Number(doc.durationMs) || 12000);
  const sampleTimes = mode === 'video'
    ? (Array.isArray(options.sampleTimesMs) && options.sampleTimesMs.length
        ? options.sampleTimesMs
        : [0, Math.round(durationMs / 2), Math.max(0, durationMs - 250)])
        .map((value) => Math.max(0, Math.min(durationMs, Number(value) || 0)))
        .slice(0, 12)
    : [0];
  const validation = validateCreativeSceneLayout(doc, { mode });
  const inventory = getCreativeElementInventory({ includeHidden: options.includeHidden !== false });
  const keyframes = mode === 'video' ? checkCreativeKeyframes() : null;
  const captions = mode === 'video' ? checkCreativeCaptionTiming() : null;
  const audioSync = mode === 'video' ? checkCreativeAudioSync() : null;
  const traces = sampleTimes.map((atMs) => getCreativeFrameTraceAt(atMs));
  const diffs = traces.slice(1).map((trace, index) => ({
    leftAtMs: traces[index].atMs,
    rightAtMs: trace.atMs,
    changed: diffCreativeFrameTraces(traces[index], trace),
  }));
  const issues = [];
  (validation.issues || []).forEach((issue) => {
    issues.push({
      severity: issue.severity || 'warn',
      code: issue.code || 'layout_issue',
      message: issue.message || issue.code || 'Layout issue',
      elementIds: issue.elementIds || [],
      source: 'layout',
    });
  });
  if (mode === 'video' && keyframes) {
    if (keyframes.animatedCount < Math.min(3, Math.max(1, inventory.length))) {
      issues.push({ severity: 'warn', code: 'weak_motion_progression', message: 'Few layers have meaningful keyframed motion.', source: 'timeline' });
    }
    keyframes.elements.forEach((entry) => {
      entry.warnings.forEach((warning) => {
        issues.push({ severity: 'warn', code: warning, message: `${entry.label} has ${warning.replace(/_/g, ' ')}.`, elementIds: [entry.id], source: 'keyframes' });
      });
    });
  }
  if (mode === 'video' && captions) {
    captions.issues.forEach((issue) => {
      issues.push({ severity: 'warn', code: issue.code, message: `Caption timing issue: ${issue.code.replace(/_/g, ' ')}.`, elementIds: issue.id ? [issue.id] : (issue.ids || []), source: 'captions' });
    });
  }
  if (mode === 'video' && audioSync) {
    audioSync.issues.forEach((issue) => {
      if (issue.severity === 'info' && issue.code === 'no_audio_track') return;
      issues.push({ severity: issue.severity || 'warn', code: issue.code, message: issue.message || `Audio issue: ${issue.code.replace(/_/g, ' ')}.`, source: 'audio' });
    });
  }
  if (mode === 'video') {
    traces.forEach((trace) => {
      if (trace.activeCount === 0) {
        issues.push({ severity: 'error', code: 'blank_frame', message: `No active layers at ${formatCreativeTimelineTime(trace.atMs)}.`, source: 'frames' });
      }
    });
    diffs.forEach((diff) => {
      if (!diff.changed.length) {
        issues.push({ severity: 'warn', code: 'static_frame_span', message: `No scene graph changes between ${formatCreativeTimelineTime(diff.leftAtMs)} and ${formatCreativeTimelineTime(diff.rightAtMs)}.`, source: 'frames' });
      }
    });
  }
  const assetUsage = {
    imageCount: inventory.filter((entry) => entry.type === 'image').length,
    videoCount: inventory.filter((entry) => entry.type === 'video').length,
    iconCount: inventory.filter((entry) => entry.type === 'icon').length,
    lottieCount: inventory.filter((entry) => entry.type === 'lottie').length,
    motionTemplateCount: Array.isArray(doc.motionTemplates) ? doc.motionTemplates.length : 0,
    indexedAssets: Array.isArray(creativeAssetsState?.indexedAssets) ? creativeAssetsState.indexedAssets.length : 0,
  };
  if (mode === 'video' && assetUsage.imageCount + assetUsage.videoCount + assetUsage.iconCount + assetUsage.lottieCount + assetUsage.motionTemplateCount < 2) {
    issues.push({ severity: 'warn', code: 'thin_visual_system', message: 'Video has too few media/icon/template anchors to feel designed.', source: 'assets' });
  }
  const errorCount = issues.filter((issue) => issue.severity === 'error').length;
  const warnCount = issues.filter((issue) => issue.severity === 'warn').length;
  const score = Math.max(0, Math.min(100, 100 - (errorCount * 30) - (warnCount * 8)));
  return {
    ok: errorCount === 0,
    ship: errorCount === 0 && warnCount <= 2,
    score,
    mode,
    sceneHash: hashCreativeObject(doc),
    scene: summarizeCreativeSceneForCommand(),
    sampleTimesMs: sampleTimes,
    issueSummary: { errors: errorCount, warnings: warnCount, info: issues.filter((issue) => issue.severity === 'info').length },
    issues,
    assetUsage,
    validation,
    keyframes,
    captions,
    audioSync,
    traces,
    diffs,
    recommendation: errorCount
      ? 'Fix error-level frame/layout issues before export.'
      : (warnCount > 2 ? 'Improve warnings before final export for a more polished video.' : 'Ready for export after visual snapshot review.'),
  };
}
