// Split an image into layers and refine masks.
import { escHtml, showToast } from '../../../utils.js';
import { clamp } from '../shared.js';
import {
  assignCreativeInspectorTab, creativeMediaSourceUrl, creativeSceneDoc, ensureCreativeSceneForMode, getSelectedCreativeElement,
  setCreativeSceneDoc, setCreativeSelection,
} from './scene-state.js';
import { createSceneDocument, executeSceneGraphOps } from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { ensureCreativeFeatureRuntime } from './feature-loaders.js';
import { applySessionCreativeMode, normalizeCreativeMode, persistCreativeMode } from './mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import { canvasProjectRoot } from '../canvas/project.js';
import { getCurrentChatModeSessionId } from '../browser/session.js';
import { renderChatMessages } from '../messages/timeline.js';
import { assignCreativeHtmlMotionClip } from './html-motion-clips.js';
import { loadCreativeAssets } from './library.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

export function loadCreativeImageElement(source) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not load image pixels.'));
    img.decoding = 'async';
    img.crossOrigin = 'anonymous';
    img.src = creativeMediaSourceUrl(source);
  });
}

function cssRgbaFromPixel(data, offset) {
  const r = data[offset];
  const g = data[offset + 1];
  const b = data[offset + 2];
  const a = data[offset + 3];
  if (a >= 255) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, a / 255)).toFixed(3)})`;
}

function pixelsHaveSameColor(data, leftOffset, rightOffset) {
  return data[leftOffset] === data[rightOffset]
    && data[leftOffset + 1] === data[rightOffset + 1]
    && data[leftOffset + 2] === data[rightOffset + 2]
    && data[leftOffset + 3] === data[rightOffset + 3];
}

function isLikelySpriteSheetForegroundPixel(data, offset) {
  const alpha = data[offset + 3];
  if (alpha <= 10) return false;
  if (alpha < 220) return true;
  const r = data[offset];
  const g = data[offset + 1];
  const b = data[offset + 2];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max >= 34) return true;
  return max >= 24 && max - min >= 10;
}

function dilateBinaryMask(mask, width, height, radius) {
  const dilated = new Uint8Array(mask.length);
  const r = Math.max(1, Math.round(radius) || 1);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!mask[(y * width) + x]) continue;
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(width - 1, x + r);
      const y0 = Math.max(0, y - r);
      const y1 = Math.min(height - 1, y + r);
      for (let yy = y0; yy <= y1; yy += 1) {
        const row = yy * width;
        for (let xx = x0; xx <= x1; xx += 1) {
          dilated[row + xx] = 1;
        }
      }
    }
  }
  return dilated;
}

function getConnectedMaskBoxes(mask, width, height) {
  const visited = new Uint8Array(mask.length);
  const boxes = [];
  const queue = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const start = (y * width) + x;
      if (!mask[start] || visited[start]) continue;
      let qIndex = 0;
      let count = 0;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      visited[start] = 1;
      queue.length = 0;
      queue.push(start);
      while (qIndex < queue.length) {
        const idx = queue[qIndex++];
        const px = idx % width;
        const py = Math.floor(idx / width);
        count += 1;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        const neighbors = [
          px > 0 ? idx - 1 : -1,
          px < width - 1 ? idx + 1 : -1,
          py > 0 ? idx - width : -1,
          py < height - 1 ? idx + width : -1,
        ];
        for (const next of neighbors) {
          if (next < 0 || !mask[next] || visited[next]) continue;
          visited[next] = 1;
          queue.push(next);
        }
      }
      boxes.push({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, count });
    }
  }
  return boxes;
}

function boxesTouchOrOverlap(a, b, margin) {
  return a.x <= b.x + b.width + margin
    && b.x <= a.x + a.width + margin
    && a.y <= b.y + b.height + margin
    && b.y <= a.y + a.height + margin;
}

function boxOverlapRatio(a, b) {
  const left = Math.max(Number(a.x) || 0, Number(b.x) || 0);
  const top = Math.max(Number(a.y) || 0, Number(b.y) || 0);
  const right = Math.min((Number(a.x) || 0) + (Number(a.width) || 0), (Number(b.x) || 0) + (Number(b.width) || 0));
  const bottom = Math.min((Number(a.y) || 0) + (Number(a.height) || 0), (Number(b.y) || 0) + (Number(b.height) || 0));
  const area = Math.max(0, right - left) * Math.max(0, bottom - top);
  const minArea = Math.max(1, Math.min((Number(a.width) || 0) * (Number(a.height) || 0), (Number(b.width) || 0) * (Number(b.height) || 0)));
  return area / minArea;
}

function mergeNearbyBoxes(boxes, margin) {
  const merged = boxes.map((box) => ({ ...box }));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < merged.length; i += 1) {
      for (let j = i + 1; j < merged.length; j += 1) {
        if (!boxesTouchOrOverlap(merged[i], merged[j], margin)) continue;
        const left = Math.min(merged[i].x, merged[j].x);
        const top = Math.min(merged[i].y, merged[j].y);
        const right = Math.max(merged[i].x + merged[i].width, merged[j].x + merged[j].width);
        const bottom = Math.max(merged[i].y + merged[i].height, merged[j].y + merged[j].height);
        merged[i] = {
          x: left,
          y: top,
          width: right - left,
          height: bottom - top,
          count: (merged[i].count || 0) + (merged[j].count || 0),
        };
        merged.splice(j, 1);
        changed = true;
        break;
      }
      if (changed) break;
    }
  }
  return merged;
}

function padAndClampBox(box, pad, width, height) {
  const x = Math.max(0, Math.floor(box.x - pad));
  const y = Math.max(0, Math.floor(box.y - pad));
  const right = Math.min(width, Math.ceil(box.x + box.width + pad));
  const bottom = Math.min(height, Math.ceil(box.y + box.height + pad));
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
    count: box.count || 0,
  };
}

function findMaskProjectionSegments(mask, width, height, box, axis, options = {}) {
  const minGap = Math.max(2, Math.round(Number(options.minGap) || 2));
  const minSegment = Math.max(4, Math.round(Number(options.minSegment) || 4));
  const segments = [];
  const start = axis === 'x' ? box.x : box.y;
  const length = axis === 'x' ? box.width : box.height;
  const crossStart = axis === 'x' ? box.y : box.x;
  const crossLength = axis === 'x' ? box.height : box.width;
  const threshold = Math.max(0, Math.round(crossLength * (Number(options.thresholdRatio) || 0.04)));
  const projection = new Array(length).fill(0);
  for (let i = 0; i < length; i += 1) {
    const coord = start + i;
    let count = 0;
    for (let j = 0; j < crossLength; j += 1) {
      const cross = crossStart + j;
      const x = axis === 'x' ? coord : cross;
      const y = axis === 'x' ? cross : coord;
      if (x < 0 || x >= width || y < 0 || y >= height) continue;
      if (mask[(y * width) + x]) count += 1;
    }
    projection[i] = count;
  }

  let segmentStart = 0;
  let gapStart = -1;
  for (let i = 0; i <= length; i += 1) {
    const isGap = i >= length || projection[i] <= threshold;
    if (isGap && gapStart < 0) {
      gapStart = i;
    } else if (!isGap && gapStart >= 0) {
      if (gapStart - segmentStart >= minSegment && i - gapStart >= minGap) {
        segments.push({ start: start + segmentStart, end: start + gapStart });
        segmentStart = i;
      }
      gapStart = -1;
    }
    if (i >= length && segmentStart < length && length - segmentStart >= minSegment) {
      segments.push({ start: start + segmentStart, end: start + length });
    }
  }
  return segments.length ? segments : [{ start, end: start + length }];
}

function trimMaskBox(mask, width, height, box) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;
  const left = Math.max(0, Math.floor(box.x));
  const top = Math.max(0, Math.floor(box.y));
  const right = Math.min(width, Math.ceil(box.x + box.width));
  const bottom = Math.min(height, Math.ceil(box.y + box.height));
  for (let y = top; y < bottom; y += 1) {
    const row = y * width;
    for (let x = left; x < right; x += 1) {
      if (!mask[row + x]) continue;
      count += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (!count) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, count };
}

function splitMergedSpriteSheetBoxes(boxes, mask, width, height, options = {}) {
  const maxSide = Math.max(width, height);
  const minBoxSize = Math.max(10, Math.round(Number(options.minBoxSize) || maxSide * 0.035));
  const minArea = Math.max(60, Math.round(Number(options.minArea) || width * height * 0.00055));
  const maxArea = Math.max(minArea, Number(options.maxArea) || width * height * 0.38);
  const minGap = Math.max(3, Math.round(maxSide * 0.008));
  const splitBoxes = [];

  for (const box of boxes) {
    const xSegments = findMaskProjectionSegments(mask, width, height, box, 'x', {
      minGap,
      minSegment: minBoxSize,
      thresholdRatio: 0.035,
    });
    const ySegments = findMaskProjectionSegments(mask, width, height, box, 'y', {
      minGap,
      minSegment: minBoxSize,
      thresholdRatio: 0.035,
    });
    const shouldSplit = xSegments.length > 1 || ySegments.length > 1;
    if (!shouldSplit) {
      splitBoxes.push(box);
      continue;
    }
    for (const ySeg of ySegments) {
      for (const xSeg of xSegments) {
        const candidate = trimMaskBox(mask, width, height, {
          x: xSeg.start,
          y: ySeg.start,
          width: xSeg.end - xSeg.start,
          height: ySeg.end - ySeg.start,
        });
        if (!candidate) continue;
        if (candidate.count < minArea) continue;
        if (candidate.width < minBoxSize || candidate.height < minBoxSize) continue;
        if (candidate.width * candidate.height > maxArea) continue;
        splitBoxes.push(candidate);
      }
    }
  }

  const deduped = [];
  for (const box of splitBoxes.sort((a, b) => (a.y - b.y) || (a.x - b.x))) {
    const duplicate = deduped.some((candidate) => boxOverlapRatio(candidate, box) > 0.82);
    if (!duplicate) deduped.push(box);
  }
  return deduped;
}

function medianNumber(values) {
  const nums = values.map((value) => Number(value)).filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

function clusterBoxCenters(boxes, axis, tolerance) {
  const centerKey = axis === 'x' ? 'cx' : 'cy';
  const clusters = [];
  boxes
    .map((box) => ({ ...box, cx: box.x + box.width / 2, cy: box.y + box.height / 2 }))
    .sort((a, b) => a[centerKey] - b[centerKey])
    .forEach((box) => {
      const center = box[centerKey];
      const existing = clusters.find((cluster) => Math.abs(cluster.center - center) <= tolerance);
      if (existing) {
        existing.items.push(box);
        existing.center = medianNumber(existing.items.map((item) => item[centerKey]));
      } else {
        clusters.push({ center, items: [box] });
      }
    });
  return clusters;
}

function isLikelySpriteSheetArrangement(boxes, canvasWidth, canvasHeight) {
  if (!Array.isArray(boxes) || boxes.length < 6) return false;
  const medianW = medianNumber(boxes.map((box) => box.width));
  const medianH = medianNumber(boxes.map((box) => box.height));
  if (medianW <= 0 || medianH <= 0) return false;
  const sizeConsistent = boxes.filter((box) => (
    box.width >= medianW * 0.55
    && box.width <= medianW * 1.75
    && box.height >= medianH * 0.55
    && box.height <= medianH * 1.75
  ));
  if (sizeConsistent.length / boxes.length < 0.68) return false;

  const rows = clusterBoxCenters(sizeConsistent, 'y', Math.max(10, medianH * 0.42));
  const cols = clusterBoxCenters(sizeConsistent, 'x', Math.max(10, medianW * 0.42));
  if (rows.length < 2 || cols.length < 2) return false;
  if (rows.some((row) => row.items.length < 2) && rows.length > 2) return false;

  const gridSlots = rows.length * cols.length;
  const occupancy = sizeConsistent.length / Math.max(1, gridSlots);
  if (occupancy < 0.42 || occupancy > 1.25) return false;

  const medianArea = Math.max(1, medianW * medianH);
  const totalBoxArea = sizeConsistent.reduce((sum, box) => sum + (box.width * box.height), 0);
  const canvasArea = Math.max(1, canvasWidth * canvasHeight);
  const areaRatio = totalBoxArea / canvasArea;
  if (medianArea / canvasArea > 0.32) return false;
  if (areaRatio < 0.08 || areaRatio > 0.82) return false;

  const rowCenters = rows.map((row) => row.center).sort((a, b) => a - b);
  const colCenters = cols.map((col) => col.center).sort((a, b) => a - b);
  const rowGaps = rowCenters.slice(1).map((center, index) => center - rowCenters[index]);
  const colGaps = colCenters.slice(1).map((center, index) => center - colCenters[index]);
  const medianRowGap = medianNumber(rowGaps);
  const medianColGap = medianNumber(colGaps);
  const rowGapRegular = rowGaps.length <= 1 || rowGaps.filter((gap) => gap >= medianRowGap * 0.55 && gap <= medianRowGap * 1.65).length / rowGaps.length >= 0.65;
  const colGapRegular = colGaps.length <= 1 || colGaps.filter((gap) => gap >= medianColGap * 0.55 && gap <= medianColGap * 1.65).length / colGaps.length >= 0.65;
  return rowGapRegular && colGapRegular;
}

function detectSpriteSheetTileBoxes(imageData) {
  const width = Math.max(1, Number(imageData?.width) || 1);
  const height = Math.max(1, Number(imageData?.height) || 1);
  const data = imageData?.data;
  if (!data || width < 64 || height < 64) return [];
  const maxSide = Math.max(width, height);
  const mask = new Uint8Array(width * height);
  let foregroundCount = 0;
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    if (isLikelySpriteSheetForegroundPixel(data, i)) {
      mask[p] = 1;
      foregroundCount += 1;
    }
  }
  const foregroundRatio = foregroundCount / Math.max(1, width * height);
  if (foregroundRatio < 0.01 || foregroundRatio > 0.72) return [];
  const dilated = dilateBinaryMask(mask, width, height, Math.max(2, Math.round(maxSide / 160)));
  const minBoxSize = Math.max(12, Math.round(maxSide * 0.035));
  const minArea = Math.max(80, Math.round(width * height * 0.00055));
  const maxArea = width * height * 0.38;
  const rawBoxes = getConnectedMaskBoxes(dilated, width, height)
    .filter((box) => box.count >= minArea)
    .filter((box) => box.width >= minBoxSize && box.height >= minBoxSize)
    .filter((box) => box.width * box.height <= maxArea);
  if (rawBoxes.length < 2) return [];
  const merged = mergeNearbyBoxes(rawBoxes, Math.max(1, Math.round(maxSide * 0.004)));
  const split = splitMergedSpriteSheetBoxes(merged, mask, width, height, { minBoxSize, minArea, maxArea });
  const pad = Math.max(2, Math.round(maxSide * 0.007));
  const boxes = split
    .map((box) => padAndClampBox(box, pad, width, height))
    .filter((box) => box.width >= minBoxSize && box.height >= minBoxSize)
    .filter((box) => box.width * box.height <= maxArea)
    .sort((a, b) => (a.y - b.y) || (a.x - b.x));
  if (boxes.length < 2 || boxes.length > 120) return [];
  if (!isLikelySpriteSheetArrangement(boxes, width, height)) return [];
  return boxes;
}

async function canvasTryExtractSpriteSheetTilesFromSource(source) {
  let img = null;
  try {
    img = await loadCreativeImageElement(source);
  } catch {
    return false;
  }
  const naturalW = Math.max(1, Math.round(Number(img.naturalWidth) || img.width || 1));
  const naturalH = Math.max(1, Math.round(Number(img.naturalHeight) || img.height || 1));
  const maxSide = Math.max(naturalW, naturalH);
  if (maxSide <= 96 || maxSide > 2400) return false;

  let sourceCanvas = null;
  let imageData = null;
  try {
    sourceCanvas = document.createElement('canvas');
    sourceCanvas.width = naturalW;
    sourceCanvas.height = naturalH;
    const ctx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.clearRect(0, 0, naturalW, naturalH);
    ctx.drawImage(img, 0, 0, naturalW, naturalH);
    imageData = ctx.getImageData(0, 0, naturalW, naturalH);
  } catch {
    return false;
  }

  const boxes = detectSpriteSheetTileBoxes(imageData);
  if (boxes.length < 2) return false;

  const selected = getSelectedCreativeElement();
  const selectedSource = selected?.type === 'image' ? normalizeCanvasPath(selected.meta?.source || '') : '';
  const targetSource = normalizeCanvasPath(source || '');
  const replaceSelected = !!selectedSource && selectedSource === targetSource;
  const canvasW = Math.max(1, Number(creativeSceneDoc.width) || naturalW);
  const canvasH = Math.max(1, Number(creativeSceneDoc.height) || naturalH);
  const scale = replaceSelected
    ? {
        x: Math.max(0.01, Number(selected.width) / naturalW || 1),
        y: Math.max(0.01, Number(selected.height) / naturalH || 1),
      }
    : {
        x: Math.min(canvasW * 0.9 / naturalW, canvasH * 0.9 / naturalH, 1),
        y: Math.min(canvasW * 0.9 / naturalW, canvasH * 0.9 / naturalH, 1),
      };
  const baseX = replaceSelected ? Number(selected.x) || 0 : Math.round((canvasW - (naturalW * scale.x)) / 2);
  const baseY = replaceSelected ? Number(selected.y) || 0 : Math.round((canvasH - (naturalH * scale.y)) / 2);
  const baseZ = replaceSelected
    ? Math.max(0, Number(selected.zIndex) || 0)
    : Math.max(0, ...(creativeSceneDoc.elements || []).map((element) => Number(element.zIndex) || 0)) + 1;
  const ops = replaceSelected ? [{ op: 'delete', id: selected.id }] : [];
  const tileIds = [];
  const stamp = Date.now().toString(36);
  boxes.forEach((box, index) => {
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = box.width;
    cropCanvas.height = box.height;
    const cropCtx = cropCanvas.getContext('2d');
    if (!cropCtx) return;
    cropCtx.imageSmoothingEnabled = false;
    cropCtx.drawImage(sourceCanvas, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
    const id = `sprite_tile_${stamp}_${index.toString(36)}`;
    tileIds.push(id);
    ops.push({
      op: 'add',
      id,
      type: 'image',
      x: Math.round(baseX + (box.x * scale.x)),
      y: Math.round(baseY + (box.y * scale.y)),
      width: Math.max(8, Math.round(box.width * scale.x)),
      height: Math.max(8, Math.round(box.height * scale.y)),
      zIndex: baseZ + index,
      meta: {
        source: cropCanvas.toDataURL('image/png'),
        fit: 'cover',
        radius: 0,
        role: 'sprite_sheet_tile',
        sourceSheet: targetSource,
        crop: {
          x: box.x,
          y: box.y,
          width: box.width,
          height: box.height,
          naturalWidth: naturalW,
          naturalHeight: naturalH,
        },
      },
    });
  });
  if (!tileIds.length) return false;

  const nextDoc = executeSceneGraphOps(creativeSceneDoc, ops);
  assignCreativeHtmlMotionClip(null);
  setCreativeSceneDoc(nextDoc, { recordHistory: true, render: false, persist: false });
  setCreativeSelection(tileIds[0] || null, { render: false, persist: false });
  assignCreativeInspectorTab('layers');
  renderCreativeWorkspace();
  persistActiveChat();
  addProcessEntry('info', `Extracted sprite sheet into ${tileIds.length} movable image tile layer${tileIds.length === 1 ? '' : 's'}.`);
  showToast('Sprite sheet extracted', `${tileIds.length} movable image tile layer${tileIds.length === 1 ? '' : 's'} created.`, 'success');
  return true;
}

async function canvasTryExtractSpriteLayersFromSource(source) {
  let img = null;
  try {
    img = await loadCreativeImageElement(source);
  } catch {
    return false;
  }
  const spriteW = Math.max(1, Math.round(Number(img.naturalWidth) || img.width || 1));
  const spriteH = Math.max(1, Math.round(Number(img.naturalHeight) || img.height || 1));
  const spriteMax = Math.max(spriteW, spriteH);
  if (spriteMax > 96) return false;

  let imageData = null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = spriteW;
    canvas.height = spriteH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.clearRect(0, 0, spriteW, spriteH);
    ctx.drawImage(img, 0, 0, spriteW, spriteH);
    imageData = ctx.getImageData(0, 0, spriteW, spriteH);
  } catch {
    return false;
  }

  const data = imageData.data;
  let coloredPixelCount = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 8) coloredPixelCount += 1;
  }
  if (!coloredPixelCount) {
    showToast('No visible pixels found', 'The sprite appears to be fully transparent.', 'error');
    return true;
  }

  const selected = getSelectedCreativeElement();
  const selectedSource = selected?.type === 'image' ? normalizeCanvasPath(selected.meta?.source || '') : '';
  const targetSource = normalizeCanvasPath(source || '');
  const replaceSelected = !!selectedSource && selectedSource === targetSource;
  const canvasW = Math.max(1, Number(creativeSceneDoc.width) || 1080);
  const canvasH = Math.max(1, Number(creativeSceneDoc.height) || 1080);
  let cellW = 10;
  let cellH = 10;
  let baseX = 0;
  let baseY = 0;
  if (replaceSelected) {
    cellW = Math.max(8, Number(selected.width) / spriteW || 8);
    cellH = Math.max(8, Number(selected.height) / spriteH || 8);
    baseX = Number(selected.x) || 0;
    baseY = Number(selected.y) || 0;
  } else {
    const preferredCell = spriteMax <= 8 ? 40 : spriteMax <= 16 ? 28 : spriteMax <= 32 ? 18 : 10;
    const maxW = Math.max(64, canvasW * 0.72);
    const maxH = Math.max(64, canvasH * 0.72);
    const fit = Math.min(maxW / (spriteW * preferredCell), maxH / (spriteH * preferredCell), 1);
    const fittedCell = Math.max(8, preferredCell * fit);
    cellW = fittedCell;
    cellH = fittedCell;
    baseX = Math.round((canvasW - (spriteW * cellW)) / 2);
    baseY = Math.round((canvasH - (spriteH * cellH)) / 2);
  }

  const baseZ = replaceSelected
    ? Math.max(0, Number(selected.zIndex) || 0)
    : Math.max(0, ...(creativeSceneDoc.elements || []).map((element) => Number(element.zIndex) || 0)) + 1;
  const ops = replaceSelected ? [{ op: 'delete', id: selected.id }] : [];
  const pixelIds = [];
  const stamp = Date.now().toString(36);
  const useIndividualPixels = coloredPixelCount <= 512;
  let layerIndex = 0;
  const pushPixelLayer = (x, y, w, h, color, alpha, pixelMeta) => {
    const id = `sprite_pixel_${stamp}_${layerIndex.toString(36)}`;
    pixelIds.push(id);
    ops.push({
      op: 'add',
      id,
      type: 'shape',
      x: Math.round(baseX + (x * cellW)),
      y: Math.round(baseY + (y * cellH)),
      width: Math.max(8, Math.round(w * cellW)),
      height: Math.max(8, Math.round(h * cellH)),
      zIndex: baseZ + layerIndex,
      meta: {
        shape: 'rect',
        fill: color,
        stroke: 'transparent',
        strokeWidth: 0,
        radius: 0,
        role: useIndividualPixels ? 'sprite_pixel' : 'sprite_pixel_run',
        sprite: {
          source: targetSource,
          width: spriteW,
          height: spriteH,
          alpha,
          ...pixelMeta,
        },
      },
    });
    layerIndex += 1;
  };

  if (useIndividualPixels) {
    for (let y = 0; y < spriteH; y += 1) {
      for (let x = 0; x < spriteW; x += 1) {
        const offset = ((y * spriteW) + x) * 4;
        const alpha = data[offset + 3];
        if (alpha <= 8) continue;
        pushPixelLayer(x, y, 1, 1, cssRgbaFromPixel(data, offset), alpha, { x, y });
      }
    }
  } else {
    for (let y = 0; y < spriteH; y += 1) {
      let x = 0;
      while (x < spriteW) {
        const offset = ((y * spriteW) + x) * 4;
        const alpha = data[offset + 3];
        if (alpha <= 8) {
          x += 1;
          continue;
        }
        let runW = 1;
        while (x + runW < spriteW) {
          const nextOffset = ((y * spriteW) + x + runW) * 4;
          if (data[nextOffset + 3] <= 8 || !pixelsHaveSameColor(data, offset, nextOffset)) break;
          runW += 1;
        }
        pushPixelLayer(x, y, runW, 1, cssRgbaFromPixel(data, offset), alpha, { x, y, runWidth: runW });
        x += runW;
      }
    }
  }

  const nextDoc = executeSceneGraphOps(creativeSceneDoc, ops);
  assignCreativeHtmlMotionClip(null);
  setCreativeSceneDoc(nextDoc, { recordHistory: true, render: false, persist: false });
  setCreativeSelection(pixelIds[0] || null, { render: false, persist: false });
  assignCreativeInspectorTab('layers');
  renderCreativeWorkspace();
  persistActiveChat();
  addProcessEntry('info', `Extracted sprite into ${pixelIds.length} editable pixel layer${pixelIds.length === 1 ? '' : 's'} (${spriteW}x${spriteH}).`);
  showToast('Sprite layers extracted', `${pixelIds.length} editable layer${pixelIds.length === 1 ? '' : 's'} created from ${spriteW}x${spriteH} pixels.`, 'success');
  return true;
}

function isCreativeCropCandidateElement(element) {
  const meta = element?.meta || {};
  const extraction = meta.extraction || {};
  if (extraction.cropCandidate === true) return true;
  if (element?.type === 'image' && extraction.source === 'image-to-layers' && !String(meta.source || '').trim()) return true;
  if (element?.type === 'shape' && extraction.source === 'image-to-layers') {
    const role = String(meta.role || '').toLowerCase();
    const fill = String(meta.fill || '').toLowerCase().replace(/\s+/g, '');
    return role === 'object_candidate' || fill === 'rgba(255,255,255,0.01)' || fill === 'transparent';
  }
  return false;
}

async function materializeCreativeCropCandidateLayers(scene, source) {
  const candidateIndexes = (scene?.elements || [])
    .map((element, index) => ({ element, index }))
    .filter(({ element }) => isCreativeCropCandidateElement(element));
  if (!candidateIndexes.length) return scene;

  let img = null;
  try {
    img = await loadCreativeImageElement(source);
  } catch {
    return scene;
  }
  const naturalW = Math.max(1, Math.round(Number(img.naturalWidth) || img.width || 1));
  const naturalH = Math.max(1, Math.round(Number(img.naturalHeight) || img.height || 1));
  const sceneW = Math.max(1, Number(scene?.width) || naturalW);
  const sceneH = Math.max(1, Number(scene?.height) || naturalH);
  const scaleX = naturalW / sceneW;
  const scaleY = naturalH / sceneH;
  const sourceCanvas = document.createElement('canvas');
  sourceCanvas.width = naturalW;
  sourceCanvas.height = naturalH;
  const sourceCtx = sourceCanvas.getContext('2d');
  if (!sourceCtx) return scene;
  sourceCtx.clearRect(0, 0, naturalW, naturalH);
  sourceCtx.drawImage(img, 0, 0, naturalW, naturalH);

  const nextScene = createSceneDocument(scene);
  const targetSource = normalizeCanvasPath(source || '');
  candidateIndexes.forEach(({ element, index }, candidateIndex) => {
    const rawX = Math.max(0, Math.floor((Number(element.x) || 0) * scaleX));
    const rawY = Math.max(0, Math.floor((Number(element.y) || 0) * scaleY));
    const rawW = Math.max(1, Math.ceil((Number(element.width) || 1) * scaleX));
    const rawH = Math.max(1, Math.ceil((Number(element.height) || 1) * scaleY));
    const sx = Math.max(0, Math.min(naturalW - 1, rawX));
    const sy = Math.max(0, Math.min(naturalH - 1, rawY));
    const sw = Math.max(1, Math.min(naturalW - sx, rawW));
    const sh = Math.max(1, Math.min(naturalH - sy, rawH));
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = sw;
    cropCanvas.height = sh;
      const cropCtx = cropCanvas.getContext('2d');
      if (!cropCtx) return;
      cropCtx.imageSmoothingEnabled = false;
      cropCtx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
      const alphaBounds = applyApproximateObjectAlphaToCanvas(cropCanvas);
      let layerCanvas = cropCanvas;
      let nextX = element.x;
      let nextY = element.y;
      let nextW = element.width;
      let nextH = element.height;
      if (alphaBounds && alphaBounds.width > 0 && alphaBounds.height > 0) {
        const pad = Math.min(8, Math.max(2, Math.round(Math.min(alphaBounds.width, alphaBounds.height) * 0.03)));
        const trimX = Math.max(0, alphaBounds.x - pad);
        const trimY = Math.max(0, alphaBounds.y - pad);
        const trimW = Math.min(sw - trimX, alphaBounds.width + pad * 2);
        const trimH = Math.min(sh - trimY, alphaBounds.height + pad * 2);
        const trimmed = document.createElement('canvas');
        trimmed.width = Math.max(1, trimW);
        trimmed.height = Math.max(1, trimH);
        const trimmedCtx = trimmed.getContext('2d');
        if (trimmedCtx) {
          trimmedCtx.drawImage(cropCanvas, trimX, trimY, trimW, trimH, 0, 0, trimW, trimH);
          layerCanvas = trimmed;
          nextX = (sx + trimX) / scaleX;
          nextY = (sy + trimY) / scaleY;
          nextW = trimW / scaleX;
          nextH = trimH / scaleY;
        }
      }
      const existingMeta = element.meta || {};
      nextScene.elements[index] = {
        ...element,
        id: element.id || `materialized_crop_${Date.now().toString(36)}_${candidateIndex.toString(36)}`,
        type: 'image',
        x: Math.round(nextX),
        y: Math.round(nextY),
        width: Math.max(1, Math.round(nextW)),
        height: Math.max(1, Math.round(nextH)),
        locked: false,
        visible: element.visible !== false,
        meta: {
          ...existingMeta,
          source: layerCanvas.toDataURL('image/png'),
          fit: 'contain',
          radius: 0,
          role: existingMeta.role || 'object_crop',
          sourceImage: targetSource,
          extraction: {
            ...(existingMeta.extraction || {}),
            source: 'image-to-layers',
            cropCandidate: false,
            materializedCrop: true,
            alphaCutoutFallback: !!alphaBounds,
          },
          crop: {
            x: sx,
            y: sy,
            width: sw,
            height: sh,
            trim: alphaBounds || null,
            naturalWidth: naturalW,
            naturalHeight: naturalH,
          },
      },
    };
  });
  return createSceneDocument(nextScene);
}

function applyApproximateObjectAlphaToCanvas(canvas) {
  const w = Math.max(1, Number(canvas?.width) || 0);
  const h = Math.max(1, Number(canvas?.height) || 0);
  if (!w || !h) return false;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  const image = ctx.getImageData(0, 0, w, h);
  const data = image.data;
  const samples = [];
  const pushSample = (x, y) => {
    const idx = (y * w + x) * 4;
    if (data[idx + 3] < 8) return;
    samples.push([data[idx], data[idx + 1], data[idx + 2]]);
  };
  const cornerSamples = [];
  const pushCornerSample = (x, y) => {
    const idx = (y * w + x) * 4;
    if (data[idx + 3] < 8) return;
    cornerSamples.push([data[idx], data[idx + 1], data[idx + 2]]);
  };
  const cornerW = Math.max(3, Math.round(w * 0.12));
  const cornerH = Math.max(3, Math.round(h * 0.12));
  for (let y = 0; y < cornerH; y++) {
    for (let x = 0; x < cornerW; x++) {
      pushCornerSample(x, y);
      pushCornerSample(w - 1 - x, y);
      pushCornerSample(x, h - 1 - y);
      pushCornerSample(w - 1 - x, h - 1 - y);
    }
  }
  for (let x = 0; x < w; x++) {
    pushSample(x, 0);
    pushSample(x, h - 1);
  }
  for (let y = 1; y < h - 1; y++) {
    pushSample(0, y);
    pushSample(w - 1, y);
  }
  if (!samples.length) return false;
  const median = (channel) => {
    const sourceSamples = cornerSamples.length >= 16 ? cornerSamples : samples;
    const values = sourceSamples.map((sample) => sample[channel]).sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)] || 0;
  };
  const bg = { r: median(0), g: median(1), b: median(2) };
  const bgSat = Math.max(bg.r, bg.g, bg.b) - Math.min(bg.r, bg.g, bg.b);
  const colorDistance = (idx) => {
    const dr = data[idx] - bg.r;
    const dg = data[idx + 1] - bg.g;
    const db = data[idx + 2] - bg.b;
    return Math.sqrt(dr * dr + dg * dg + db * db);
  };
  const saturation = (idx) => {
    const max = Math.max(data[idx], data[idx + 1], data[idx + 2]);
    const min = Math.min(data[idx], data[idx + 1], data[idx + 2]);
    return max - min;
  };
  const luminance = (idx) => 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
  const bgLum = 0.2126 * bg.r + 0.7152 * bg.g + 0.0722 * bg.b;
  const similarToBackground = (pixel) => {
    const idx = pixel * 4;
    if (data[idx + 3] < 8) return true;
    const dist = colorDistance(idx);
    const sat = saturation(idx);
    const lum = luminance(idx);
    const brightAccent = sat > 70 && lum > bgLum + 18;
    const coloredSubject = lum > bgLum + 28 || sat > Math.max(52, bgSat + 38);
    const darkMatteLike = lum <= bgLum + 18 && sat <= bgSat + 32;
    return !brightAccent && !coloredSubject && (dist < 74 || (darkMatteLike && Math.abs(lum - bgLum) < 58));
  };
  const total = w * h;
  const bgMask = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const enqueue = (pixel) => {
    if (pixel < 0 || pixel >= total || bgMask[pixel]) return;
    if (!similarToBackground(pixel)) return;
    bgMask[pixel] = 1;
    queue[tail++] = pixel;
  };
  for (let x = 0; x < w; x++) {
    enqueue(x);
    enqueue((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    enqueue(y * w);
    enqueue(y * w + w - 1);
  }
  while (head < tail) {
    const pixel = queue[head++];
    const x = pixel % w;
    const y = Math.floor(pixel / w);
    if (x > 0) enqueue(pixel - 1);
    if (x < w - 1) enqueue(pixel + 1);
    if (y > 0) enqueue(pixel - w);
    if (y < h - 1) enqueue(pixel + w);
  }
  closeMaskGaps(bgMask, w, h, 1);
  let foreground = 0;
  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;
  for (let pixel = 0; pixel < total; pixel++) {
    const idx = pixel * 4;
    const isBackground = !!bgMask[pixel];
    if (isBackground) {
      data[idx + 3] = 0;
      continue;
    }
    if (data[idx + 3] > 8) {
      foreground++;
      const x = pixel % w;
      const y = Math.floor(pixel / w);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  if (foreground < Math.max(32, total * 0.015) || foreground > total * 0.96) return null;
  featherAlphaEdges(data, bgMask, w, h);
  ctx.putImageData(image, 0, 0);
  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX + 1),
    height: Math.max(1, maxY - minY + 1),
  };
}

function closeMaskGaps(mask, w, h, iterations = 1) {
  for (let it = 0; it < iterations; it++) {
    const next = new Uint8Array(mask);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const pixel = y * w + x;
        if (mask[pixel]) continue;
        const horizontal = mask[pixel - 1] && mask[pixel + 1];
        const vertical = mask[pixel - w] && mask[pixel + w];
        if (horizontal || vertical) next[pixel] = 1;
      }
    }
    mask.set(next);
  }
}

function featherAlphaEdges(data, bgMask, w, h) {
  const alpha = new Uint8ClampedArray(w * h);
  for (let pixel = 0; pixel < alpha.length; pixel++) alpha[pixel] = data[pixel * 4 + 3];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const pixel = y * w + x;
      if (bgMask[pixel] || alpha[pixel] < 8) continue;
      const touchesBg = bgMask[pixel - 1] || bgMask[pixel + 1] || bgMask[pixel - w] || bgMask[pixel + w];
      if (touchesBg) data[pixel * 4 + 3] = Math.min(alpha[pixel], 180);
    }
  }
}

async function canvasExtractLayersFromSource(source, promptText = '', overrides = {}) {
  await ensureCreativeFeatureRuntime();
  if (creativeLayerExtractionBusy) return;
  let targetSource = normalizeCanvasPath(source || '');
  if (!targetSource) {
    const selected = getSelectedCreativeElement();
    if (selected?.type === 'image' && selected.meta?.source) {
      targetSource = normalizeCanvasPath(selected.meta.source);
    }
  }
  if (!targetSource) {
    showToast('Choose an image first', 'Select an image layer or use Extract Layers from a generated image card.', 'error');
    return;
  }
  const sid = getCurrentChatModeSessionId() || window.activeChatSessionId || window.agentSessionId || 'default';
  const requestId = canvasCreateExtractRequestId();
  creativeLayerExtractionRequestId = requestId;
  creativeLayerExtractionProgress = null;
  creativeLayerExtractionBusy = true;
  renderChatMessages();
  renderCreativeWorkspace();
  canvasShowExtractScanOverlay({ requestId, label: 'Preparing extraction', detail: 'Reading source image' });
  addProcessEntry('info', `Extracting editable layers from ${targetSource.split('/').pop() || targetSource}...`);
  try {
    if (normalizeCreativeMode(window.currentCreativeMode) !== 'image') {
      const savedMode = await persistCreativeMode(sid, 'image');
      applySessionCreativeMode(sid, savedMode, { autoOpen: true });
    }
    ensureCreativeSceneForMode(window.currentCreativeMode);
    const spriteSheetHandled = await canvasTryExtractSpriteSheetTilesFromSource(targetSource);
    if (spriteSheetHandled) return;
    const spriteHandled = await canvasTryExtractSpriteLayersFromSource(targetSource);
    if (spriteHandled) return;
    const opts = Object.assign({
      mode: 'deep',
      textEditable: true,
      useOcr: true,
      extractObjects: true,
      preserveOriginal: true,
      useSam: true,
      inpaintBackground: true,
      vectorTraceShapes: true,
      maxTextLayers: 24,
      maxShapeLayers: 16,
    }, overrides || {});
    const res = await fetch('/api/canvas/creative-extract-layers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        root: canvasProjectRoot || '',
        requestId,
        source: targetSource,
        prompt: String(promptText || ''),
        copySource: true,
        ...opts,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      throw new Error(String(data?.error || `HTTP ${res.status}`));
    }
    const nextScene = await materializeCreativeCropCandidateLayers(createSceneDocument(data.scene || {}), targetSource);
    assignCreativeHtmlMotionClip(null);
    setCreativeSceneDoc(nextScene, { recordHistory: true, render: false, persist: false });
    const selectedId = nextScene.selectedId || nextScene.elements.find((element) => element.type === 'text')?.id || nextScene.elements[nextScene.elements.length - 1]?.id || null;
    setCreativeSelection(selectedId, { render: false, persist: false });
    assignCreativeInspectorTab('layers');
    renderCreativeWorkspace();
    persistActiveChat();
    loadCreativeAssets({ force: true }).catch(() => {});
    const summary = data.sceneSummary || {};
    const textCount = Number(summary.textCount || 0);
    const elementCount = Number(summary.elementCount || nextScene.elements.length || 0);
    const warnings = Array.isArray(data.diagnostics?.warnings) ? data.diagnostics.warnings : [];
    canvasApplyExtractProgressEvent({
      requestId,
      stage: 'done',
      label: 'Editable layers ready',
      detail: `${elementCount} layer${elementCount === 1 ? '' : 's'} assembled`,
      width: nextScene.width,
      height: nextScene.height,
      boxes: (nextScene.elements || [])
        .filter((element) => element?.id !== 'extracted_background_plate' && element?.id !== 'extracted_original_reference')
        .slice(0, 18)
        .map((element) => ({
          id: element.id,
          type: element.type,
          role: element.meta?.role,
          label: element.meta?.content || element.meta?.label || element.meta?.role || element.type,
          x: element.x,
          y: element.y,
          width: element.width,
          height: element.height,
          cutoutPath: element.type === 'image' ? element.meta?.source : '',
        })),
    });
    addProcessEntry('info', `Extracted ${elementCount} layer${elementCount === 1 ? '' : 's'}${textCount ? ` with ${textCount} editable text layer${textCount === 1 ? '' : 's'}` : ''}.`);
    showToast('Layers extracted', warnings.length ? warnings[0] : `${elementCount} editable layers created.`, warnings.length ? 'info' : 'success');
  } catch (err) {
    const message = String(err?.message || err || 'Layer extraction failed.');
    addProcessEntry('error', `Extract layers failed: ${message}`);
    showToast('Extract layers failed', message, 'error');
  } finally {
    creativeLayerExtractionBusy = false;
    canvasHideExtractScanOverlay();
    creativeLayerExtractionRequestId = '';
    renderChatMessages();
    renderCreativeWorkspace();
  }
}

function canvasEnsureExtractScanStyles() {
  if (document.getElementById('creative-extract-scan-style')) return;
  const style = document.createElement('style');
  style.id = 'creative-extract-scan-style';
  style.textContent = `
    .creative-extract-scan-overlay {
      position: absolute; inset: 0; pointer-events: none; z-index: 9000;
      border-radius: inherit; overflow: hidden;
      background: rgba(8, 10, 18, 0.18);
      backdrop-filter: saturate(1.05) blur(0.4px);
      -webkit-backdrop-filter: saturate(1.05) blur(0.4px);
    }
    .creative-extract-scan-overlay::before {
      content: ''; position: absolute; left: 0; right: 0; height: 22%;
      top: -22%;
      background: linear-gradient(to bottom,
        rgba(255, 138, 0, 0) 0%,
        rgba(255, 168, 60, 0.12) 35%,
        rgba(255, 196, 110, 0.55) 50%,
        rgba(255, 168, 60, 0.12) 65%,
        rgba(255, 138, 0, 0) 100%);
      box-shadow: 0 0 60px 8px rgba(255, 168, 60, 0.35);
      animation: creative-extract-scan-sweep 2.4s ease-in-out infinite alternate;
    }
    .creative-extract-scan-overlay::after {
      content: ''; position: absolute; left: 0; right: 0; height: 2px;
      top: 0;
      background: linear-gradient(to right,
        rgba(255, 196, 110, 0) 0%,
        rgba(255, 220, 150, 0.95) 50%,
        rgba(255, 196, 110, 0) 100%);
      box-shadow: 0 0 14px 2px rgba(255, 196, 110, 0.85);
      animation: creative-extract-scan-line 2.4s ease-in-out infinite alternate;
    }
    .creative-extract-scan-grid {
      position: absolute; inset: 0;
      background-image:
        linear-gradient(rgba(255, 168, 60, 0.05) 1px, transparent 1px),
        linear-gradient(90deg, rgba(255, 168, 60, 0.05) 1px, transparent 1px);
      background-size: 24px 24px;
      mix-blend-mode: screen;
      animation: creative-extract-scan-grid-pulse 2.4s ease-in-out infinite alternate;
    }
    .creative-extract-scan-work {
      position: absolute; inset: 0; pointer-events: none;
    }
    .creative-extract-scan-box {
      position: absolute;
      border: 1.5px solid rgba(255, 181, 75, 0.95);
      background: rgba(255, 138, 0, 0.055);
      box-shadow: 0 0 0 1px rgba(0,0,0,0.45), 0 0 24px rgba(255, 138, 0, 0.22);
      animation: creative-extract-box-arrive 420ms cubic-bezier(.2,.8,.2,1) both, creative-extract-box-breathe 1.7s ease-in-out infinite alternate;
    }
    .creative-extract-scan-box[data-kind="text"] {
      border-color: rgba(96, 165, 250, 0.92);
      background: rgba(59, 130, 246, 0.065);
      box-shadow: 0 0 0 1px rgba(0,0,0,0.45), 0 0 22px rgba(96, 165, 250, 0.22);
    }
    .creative-extract-scan-box[data-kind="shape"] {
      border-color: rgba(74, 222, 128, 0.9);
      background: rgba(34, 197, 94, 0.055);
      box-shadow: 0 0 0 1px rgba(0,0,0,0.45), 0 0 22px rgba(74, 222, 128, 0.2);
    }
    .creative-extract-scan-box[data-kind="image"][data-cutout="1"] {
      border-style: dashed;
      border-color: rgba(251, 146, 60, 0.95);
      background: rgba(251, 146, 60, 0.08);
    }
    .creative-extract-scan-box::before,
    .creative-extract-scan-box::after {
      content: ''; position: absolute; width: 8px; height: 8px;
      border-color: inherit; border-style: solid; opacity: 0.95;
    }
    .creative-extract-scan-box::before {
      left: -4px; top: -4px; border-width: 2px 0 0 2px;
    }
    .creative-extract-scan-box::after {
      right: -4px; bottom: -4px; border-width: 0 2px 2px 0;
    }
    .creative-extract-scan-cutout {
      position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain;
      opacity: 0.56; filter: drop-shadow(0 0 10px rgba(255, 168, 60, 0.58));
      mix-blend-mode: screen;
    }
    .creative-extract-scan-box-label {
      position: absolute; left: 0; top: -22px; max-width: 180px;
      padding: 3px 7px; border-radius: 6px;
      background: rgba(8, 10, 18, 0.72);
      color: rgba(255,255,255,0.9);
      font: 700 10px/1.2 'Inter', system-ui, sans-serif;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      border: 1px solid rgba(255,255,255,0.12);
    }
    .creative-extract-stage-stack {
      position: absolute; left: 14px; top: 14px; display: flex; flex-direction: column; gap: 7px;
      width: min(260px, calc(100% - 28px));
    }
    .creative-extract-stage-pill {
      display: flex; align-items: center; gap: 8px;
      min-height: 28px; padding: 6px 9px; border-radius: 8px;
      background: rgba(8, 10, 18, 0.68);
      border: 1px solid rgba(255, 168, 60, 0.2);
      color: rgba(255,255,255,0.88);
      box-shadow: 0 10px 34px rgba(0,0,0,0.28);
      font: 650 11px/1.25 'Inter', system-ui, sans-serif;
      transform-origin: left center;
      animation: creative-extract-pill-in 260ms ease-out both;
    }
    .creative-extract-stage-dot {
      width: 7px; height: 7px; border-radius: 50%;
      background: rgba(255, 196, 110, 1);
      box-shadow: 0 0 12px rgba(255, 196, 110, 0.9);
      flex: 0 0 auto;
    }
    .creative-extract-stage-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .creative-extract-stage-detail {
      display: block; margin-top: 1px; color: rgba(226,232,240,0.6); font-weight: 600;
    }
    .creative-extract-scan-label {
      position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%);
      font: 600 11px/1.4 'Inter', system-ui, sans-serif; letter-spacing: 0.18em;
      text-transform: uppercase; color: rgba(255, 220, 150, 0.95);
      padding: 6px 14px; border-radius: 999px;
      background: rgba(8, 10, 18, 0.72);
      border: 1px solid rgba(255, 168, 60, 0.35);
      box-shadow: 0 4px 24px rgba(0,0,0,0.4), 0 0 18px rgba(255, 168, 60, 0.22);
    }
    .creative-extract-scan-label::before {
      content: ''; display: inline-block; width: 6px; height: 6px; margin-right: 8px;
      border-radius: 50%; background: rgba(255, 196, 110, 1);
      box-shadow: 0 0 10px rgba(255, 196, 110, 0.9);
      animation: creative-extract-scan-pulse 1s ease-in-out infinite;
      vertical-align: middle;
    }
    @keyframes creative-extract-scan-sweep {
      0% { top: -22%; }
      100% { top: 100%; }
    }
    @keyframes creative-extract-scan-line {
      0% { top: 0; }
      100% { top: calc(100% - 2px); }
    }
    @keyframes creative-extract-scan-grid-pulse {
      0% { opacity: 0.55; }
      100% { opacity: 1; }
    }
    @keyframes creative-extract-scan-pulse {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.5); opacity: 0.6; }
    }
    @keyframes creative-extract-box-arrive {
      from { opacity: 0; transform: scale(0.96); }
      to { opacity: 1; transform: scale(1); }
    }
    @keyframes creative-extract-box-breathe {
      from { filter: brightness(0.95); }
      to { filter: brightness(1.18); }
    }
    @keyframes creative-extract-pill-in {
      from { opacity: 0; transform: translateX(-8px) scale(.98); }
      to { opacity: 1; transform: none; }
    }
  `;
  document.head.appendChild(style);
}

function canvasCreateExtractRequestId() {
  return `extract_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function canvasEnsureExtractOverlayProgressState(requestId = '') {
  if (!creativeLayerExtractionProgress || (requestId && creativeLayerExtractionProgress.requestId !== requestId)) {
    creativeLayerExtractionProgress = {
      requestId,
      width: Math.max(1, Number(creativeSceneDoc?.width) || 1),
      height: Math.max(1, Number(creativeSceneDoc?.height) || 1),
      stages: [],
      boxes: [],
      label: 'Extracting layers',
      detail: 'Preparing layer analysis',
    };
  }
  return creativeLayerExtractionProgress;
}

function canvasBuildExtractStagePills(progress) {
  const stages = Array.isArray(progress?.stages) ? progress.stages.slice(-4) : [];
  return stages.map((stage) => `
    <div class="creative-extract-stage-pill">
      <span class="creative-extract-stage-dot"></span>
      <span class="creative-extract-stage-text">
        ${escHtml(stage.label || 'Working')}
        ${stage.detail ? `<span class="creative-extract-stage-detail">${escHtml(String(stage.detail).slice(0, 96))}</span>` : ''}
      </span>
    </div>
  `).join('');
}

function canvasBuildExtractWorkOverlay(progress) {
  const sceneW = Math.max(1, Number(progress?.width) || Number(creativeSceneDoc?.width) || 1);
  const sceneH = Math.max(1, Number(progress?.height) || Number(creativeSceneDoc?.height) || 1);
  const boxes = Array.isArray(progress?.boxes) ? progress.boxes.slice(0, 18) : [];
  return boxes.map((box) => {
    const x = clamp(Number(box?.x) || 0, -sceneW, sceneW * 2);
    const y = clamp(Number(box?.y) || 0, -sceneH, sceneH * 2);
    const w = clamp(Number(box?.width) || 0, 1, sceneW * 2);
    const h = clamp(Number(box?.height) || 0, 1, sceneH * 2);
    const kind = ['text', 'shape', 'image', 'group'].includes(String(box?.type || '')) ? String(box.type) : 'shape';
    const cutoutPath = normalizeCanvasPath(box?.cutoutPath || '');
    const left = (x / sceneW) * 100;
    const top = (y / sceneH) * 100;
    const width = (w / sceneW) * 100;
    const height = (h / sceneH) * 100;
    const label = String(box?.label || box?.role || kind || 'Layer').trim();
    return `
      <div class="creative-extract-scan-box" data-kind="${escHtml(kind)}" data-cutout="${cutoutPath ? '1' : '0'}" style="left:${left.toFixed(4)}%;top:${top.toFixed(4)}%;width:${width.toFixed(4)}%;height:${height.toFixed(4)}%;">
        ${cutoutPath ? `<img class="creative-extract-scan-cutout" src="${escHtml(creativeMediaSourceUrl(cutoutPath))}" alt="">` : ''}
        ${label ? `<span class="creative-extract-scan-box-label">${escHtml(label)}</span>` : ''}
      </div>
    `;
  }).join('');
}

function canvasRenderExtractScanOverlay() {
  const overlay = document.querySelector('[data-creative-extract-scan="1"]');
  if (!overlay || !creativeLayerExtractionProgress) return;
  const progress = creativeLayerExtractionProgress;
  const labelEl = overlay.querySelector('.creative-extract-scan-label');
  if (labelEl) labelEl.textContent = progress.label || 'Extracting layers';
  const workEl = overlay.querySelector('.creative-extract-scan-work');
  if (workEl) workEl.innerHTML = canvasBuildExtractWorkOverlay(progress);
  const stackEl = overlay.querySelector('.creative-extract-stage-stack');
  if (stackEl) stackEl.innerHTML = canvasBuildExtractStagePills(progress);
}

export function canvasApplyExtractProgressEvent(msg = {}) {
  const requestId = String(msg?.requestId || '').trim();
  if (creativeLayerExtractionRequestId && requestId && requestId !== creativeLayerExtractionRequestId) return;
  if (!creativeLayerExtractionBusy && requestId && requestId !== creativeLayerExtractionRequestId) return;
  const progress = canvasEnsureExtractOverlayProgressState(requestId || creativeLayerExtractionRequestId);
  progress.width = Math.max(1, Number(msg.width) || progress.width || Number(creativeSceneDoc?.width) || 1);
  progress.height = Math.max(1, Number(msg.height) || progress.height || Number(creativeSceneDoc?.height) || 1);
  progress.label = String(msg.label || progress.label || 'Extracting layers');
  progress.detail = String(msg.detail || progress.detail || '');
  const boxes = Array.isArray(msg.boxes) ? msg.boxes : null;
  if (boxes) progress.boxes = boxes;
  progress.cleanPlatePath = normalizeCanvasPath(msg.cleanPlatePath || progress.cleanPlatePath || '');
  progress.stages = Array.isArray(progress.stages) ? progress.stages : [];
  progress.stages.push({
    stage: String(msg.stage || 'progress'),
    label: progress.label,
    detail: progress.detail,
    at: Number(msg.timestamp || Date.now()) || Date.now(),
  });
  progress.stages = progress.stages.slice(-8);
  if (!document.querySelector('[data-creative-extract-scan="1"]')) {
    canvasShowExtractScanOverlay({ requestId: progress.requestId, label: progress.label, detail: progress.detail });
  } else {
    canvasRenderExtractScanOverlay();
  }
}

function canvasShowExtractScanOverlay(options = {}) {
  canvasEnsureExtractScanStyles();
  const stage = document.getElementById('canvas-creative-stage')
    || document.getElementById('canvas-creative-stage-scroll');
  if (!stage) return;
  const requestId = String(options.requestId || creativeLayerExtractionRequestId || '').trim();
  const progress = canvasEnsureExtractOverlayProgressState(requestId);
  progress.label = String(options.label || progress.label || 'Extracting layers');
  progress.detail = String(options.detail || progress.detail || 'Preparing layer analysis');
  if (stage.querySelector('.creative-extract-scan-overlay')) {
    canvasRenderExtractScanOverlay();
    return;
  }
  const cs = getComputedStyle(stage);
  if (cs.position === 'static') stage.style.position = 'relative';
  const overlay = document.createElement('div');
  overlay.className = 'creative-extract-scan-overlay';
  overlay.setAttribute('data-creative-extract-scan', '1');
  overlay.innerHTML = `
    <div class="creative-extract-scan-grid"></div>
    <div class="creative-extract-scan-work"></div>
    <div class="creative-extract-stage-stack"></div>
    <div class="creative-extract-scan-label">${escHtml(progress.label || 'Extracting layers')}</div>
  `;
  stage.appendChild(overlay);
  canvasRenderExtractScanOverlay();
}

function canvasHideExtractScanOverlay() {
  document.querySelectorAll('[data-creative-extract-scan="1"]').forEach((el) => {
    if (el.parentNode) el.parentNode.removeChild(el);
  });
  creativeLayerExtractionProgress = null;
}

function canvasCloseExtractLayersDialog() {
  const overlay = document.getElementById('creative-extract-dialog');
  if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
}

function canvasOpenExtractLayersDialog(source = '', promptText = '') {
  let targetSource = normalizeCanvasPath(source || '');
  if (!targetSource) {
    const selected = getSelectedCreativeElement();
    if (selected?.type === 'image' && selected.meta?.source) {
      targetSource = normalizeCanvasPath(selected.meta.source);
    }
  }
  if (!targetSource) {
    showToast('Choose an image first', 'Select an image layer or open one from a generated image card.', 'error');
    return;
  }
  canvasCloseExtractLayersDialog();
  const overlay = document.createElement('div');
  overlay.id = 'creative-extract-dialog';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(8,10,18,0.62);backdrop-filter:blur(8px);z-index:9999;display:flex;align-items:center;justify-content:center;';
  overlay.innerHTML = `
    <div style="width:min(440px,92vw);background:#0f1320;border:1px solid #2a3145;border-radius:18px;padding:22px 22px 18px;box-shadow:0 32px 80px rgba(0,0,0,0.5);color:#e7ebf5;font-family:inherit;">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;">
        <div>
          <div style="font-size:15px;font-weight:600;">Extract editable layers</div>
          <div style="font-size:12px;color:#8a93a8;margin-top:2px;">${escHtml(targetSource.split('/').pop() || targetSource)}</div>
        </div>
        <button id="creative-extract-close" type="button" style="background:transparent;border:0;color:#8a93a8;font-size:18px;cursor:pointer;">×</button>
      </div>
      <div style="display:grid;gap:10px;">
        <div>
          <div style="font-size:12px;color:#8a93a8;margin-bottom:6px;">Quality</div>
          <div style="display:flex;gap:6px;">
            ${['fast','balanced','deep'].map((m) => `<button type="button" data-mode="${m}" class="cx-mode" style="flex:1;padding:8px 10px;border-radius:10px;border:1px solid #2a3145;background:${m==='deep'?'#3a3f6b':'#171c2e'};color:inherit;cursor:pointer;font-size:12px;text-transform:capitalize;">${m}</button>`).join('')}
          </div>
        </div>
        <label style="display:flex;align-items:center;gap:10px;font-size:13px;padding:6px 0;">
          <input type="checkbox" id="cx-objects" checked /> Cut out objects (SAM)
        </label>
        <label style="display:flex;align-items:center;gap:10px;font-size:13px;padding:6px 0;">
          <input type="checkbox" id="cx-text" checked /> Editable text (OCR + sampled colors)
        </label>
        <label style="display:flex;align-items:center;gap:10px;font-size:13px;padding:6px 0;">
          <input type="checkbox" id="cx-inpaint" checked /> Rebuild background for editing
        </label>
        <label style="display:flex;align-items:center;gap:10px;font-size:13px;padding:6px 0;">
          <input type="checkbox" id="cx-vector" checked /> Vector-trace shape regions
        </label>
        <label style="display:flex;align-items:center;gap:10px;font-size:13px;padding:6px 0;">
          <input type="checkbox" id="cx-keep" checked /> Keep original backup
        </label>
        <div id="cx-warn" style="font-size:11px;color:#e2a948;display:none;background:rgba(226,169,72,0.08);border:1px solid rgba(226,169,72,0.3);border-radius:8px;padding:8px 10px;margin-top:4px;"></div>
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:18px;">
        <button id="creative-extract-cancel" type="button" style="padding:9px 14px;border-radius:10px;border:1px solid #2a3145;background:#171c2e;color:inherit;cursor:pointer;font-size:13px;">Cancel</button>
        <button id="creative-extract-go" type="button" style="padding:9px 16px;border-radius:10px;border:0;background:linear-gradient(135deg,#5b6cff,#a36bff);color:#fff;cursor:pointer;font-size:13px;font-weight:600;">Extract</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  let mode = 'deep';
  const modeButtons = overlay.querySelectorAll('.cx-mode');
  modeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      mode = btn.getAttribute('data-mode') || 'deep';
      modeButtons.forEach((b) => { b.style.background = b.getAttribute('data-mode') === mode ? '#3a3f6b' : '#171c2e'; });
    });
  });

  fetch('/api/canvas/creative-model-status')
    .then((r) => r.ok ? r.json() : null)
    .then((data) => {
      if (!data?.success) return;
      const missing = (data.models || []).filter((m) => !m.available);
      if (!missing.length) return;
      const warn = overlay.querySelector('#cx-warn');
      if (!warn) return;
      warn.style.display = 'block';
      warn.innerHTML = `Missing local model${missing.length>1?'s':''}: <strong>${missing.map((m) => m.fileName).join(', ')}</strong><br/>Object cutouts and clean-plate generation will use simpler fallbacks. Run <code style="background:rgba(255,255,255,0.06);padding:2px 5px;border-radius:4px;">node scripts/download-creative-models.mjs</code> once.`;
    })
    .catch(() => {});

  overlay.querySelector('#creative-extract-close').addEventListener('click', canvasCloseExtractLayersDialog);
  overlay.querySelector('#creative-extract-cancel').addEventListener('click', canvasCloseExtractLayersDialog);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) canvasCloseExtractLayersDialog(); });
  overlay.querySelector('#creative-extract-go').addEventListener('click', () => {
    const overrides = {
      mode,
      extractObjects: overlay.querySelector('#cx-objects').checked,
      useSam: overlay.querySelector('#cx-objects').checked,
      textEditable: overlay.querySelector('#cx-text').checked,
      useOcr: overlay.querySelector('#cx-text').checked,
      inpaintBackground: overlay.querySelector('#cx-inpaint').checked,
      vectorTraceShapes: overlay.querySelector('#cx-vector').checked,
      preserveOriginal: overlay.querySelector('#cx-keep').checked,
    };
    canvasCloseExtractLayersDialog();
    canvasExtractLayersFromSource(targetSource, promptText, overrides);
  });
}

let creativeRefineMaskState = null;

function canvasStartRefineSelectedMask() {
  const selected = getSelectedCreativeElement();
  if (!selected || selected.type !== 'image') {
    showToast('Select an extracted layer', 'Pick an image layer that came from Extract Layers.', 'error');
    return;
  }
  const extraction = selected.meta?.extraction || {};
  if (!extraction.samCutout && !extraction.cutoutBbox) {
    showToast('Not a SAM cutout', 'This layer was not produced by SAM segmentation; refine is unavailable.', 'error');
    return;
  }
  const bgEl = (creativeSceneDoc?.elements || []).find((el) => el?.id === 'extracted_background_plate' || el?.meta?.role === 'inpainted_clean_plate' || el?.meta?.role === 'locked_source_reference');
  const sourcePath = bgEl?.meta?.extraction?.originalSource || bgEl?.meta?.source;
  if (!sourcePath) {
    showToast('Source missing', 'Cannot refine without the original raster.', 'error');
    return;
  }
  const bbox = extraction.cutoutBbox || { x: selected.x, y: selected.y, width: selected.width, height: selected.height };
  creativeRefineMaskState = {
    layerId: selected.id,
    source: sourcePath,
    bbox,
    points: [],
  };
  showToast('Refine mode', 'Click inside the layer to KEEP. Shift+Click to REMOVE. Press Enter to apply, Esc to cancel.', 'info');
  document.addEventListener('keydown', canvasRefineKeyHandler, true);
  document.addEventListener('click', canvasRefineClickHandler, true);
  renderCreativeWorkspace();
}

function canvasRefineClickHandler(ev) {
  if (!creativeRefineMaskState) {
    document.removeEventListener('click', canvasRefineClickHandler, true);
    return;
  }
  const stage = document.getElementById('canvas-creative-stage');
  if (!stage) return;
  if (!stage.contains(ev.target)) return;
  const rect = stage.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const sceneW = Math.max(1, Number(creativeSceneDoc?.width) || 1);
  const sceneH = Math.max(1, Number(creativeSceneDoc?.height) || 1);
  const sx = (ev.clientX - rect.left) / rect.width * sceneW;
  const sy = (ev.clientY - rect.top) / rect.height * sceneH;
  ev.preventDefault();
  ev.stopPropagation();
  canvasAddRefinePoint(sx, sy, !ev.shiftKey);
}

function canvasRefineKeyHandler(ev) {
  if (!creativeRefineMaskState) {
    document.removeEventListener('keydown', canvasRefineKeyHandler, true);
    return;
  }
  if (ev.key === 'Escape') {
    creativeRefineMaskState = null;
    document.removeEventListener('keydown', canvasRefineKeyHandler, true);
    document.removeEventListener('click', canvasRefineClickHandler, true);
    showToast('Refine cancelled', '', 'info');
    renderCreativeWorkspace();
  } else if (ev.key === 'Enter') {
    canvasApplyRefineSelectedMask().catch((err) => {
      showToast('Refine failed', String(err?.message || err), 'error');
    });
  }
}

function canvasAddRefinePoint(x, y, positive = true) {
  if (!creativeRefineMaskState) return;
  creativeRefineMaskState.points.push({ x: Math.round(x), y: Math.round(y), positive });
  addProcessEntry('info', `Refine ${positive ? '+' : '-'} (${Math.round(x)}, ${Math.round(y)}) — ${creativeRefineMaskState.points.length} point${creativeRefineMaskState.points.length===1?'':'s'}`);
}

async function canvasApplyRefineSelectedMask() {
  if (!creativeRefineMaskState) return;
  const sid = getCurrentChatModeSessionId() || window.activeChatSessionId || window.agentSessionId || 'default';
  const state = creativeRefineMaskState;
  creativeRefineMaskState = null;
  document.removeEventListener('keydown', canvasRefineKeyHandler, true);
  document.removeEventListener('click', canvasRefineClickHandler, true);
  if (!state.points.length) {
    showToast('Add at least one point', 'Click inside the object to refine.', 'error');
    return;
  }
  addProcessEntry('info', `Refining mask with ${state.points.length} point${state.points.length===1?'':'s'}...`);
  try {
    const res = await fetch('/api/canvas/creative-refine-mask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sid,
        root: canvasProjectRoot || '',
        source: state.source,
        bbox: state.bbox,
        points: state.points,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error(String(data?.error || `HTTP ${res.status}`));
    const next = createSceneDocument(creativeSceneDoc);
    const idx = next.elements.findIndex((el) => el.id === state.layerId);
    if (idx >= 0 && data.cutoutPath) {
      const layer = next.elements[idx];
      const newBbox = data.bbox || layer;
      next.elements[idx] = {
        ...layer,
        x: Number.isFinite(Number(newBbox.x)) ? Number(newBbox.x) : layer.x,
        y: Number.isFinite(Number(newBbox.y)) ? Number(newBbox.y) : layer.y,
        width: Number.isFinite(Number(newBbox.width)) ? Number(newBbox.width) : layer.width,
        height: Number.isFinite(Number(newBbox.height)) ? Number(newBbox.height) : layer.height,
        meta: {
          ...(layer.meta || {}),
          source: data.cutoutPath,
          extraction: {
            ...((layer.meta && layer.meta.extraction) || {}),
            samCutout: true,
            cutoutBbox: data.bbox || null,
            refined: true,
            refinePointCount: state.points.length,
          },
        },
      };
    }
    setCreativeSceneDoc(next, { recordHistory: true, render: true, persist: true });
    showToast('Mask refined', `${state.points.length} point${state.points.length===1?'':'s'} applied.`, 'success');
  } catch (err) {
    showToast('Refine failed', String(err?.message || err), 'error');
  }
}
export let creativeLayerExtractionBusy = false;
let creativeLayerExtractionRequestId = '';
let creativeLayerExtractionProgress = null;
window.canvasExtractLayersFromSource = canvasExtractLayersFromSource;
