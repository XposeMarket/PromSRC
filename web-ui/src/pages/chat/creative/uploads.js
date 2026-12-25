// Upload images into a scene.
import { showToast } from '../../../utils.js';
import { assignCreativeInspectorTab, ensureCreativeSceneForMode, setCreativeSceneDoc, setCreativeSelection } from './scene-state.js';
import { createSceneDocument } from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { ensureCreativeFeatureRuntime } from './feature-loaders.js';
import { applySessionCreativeMode, normalizeCreativeMode, persistCreativeMode } from './mode.js';
import { persistActiveChat } from '../session/session-switch.js';
import { canvasProjectRoot } from '../canvas/project.js';
import { getCurrentChatModeSessionId } from '../browser/session.js';
import { loadCreativeImageElement } from './layer-extraction.js';
import { assignCreativeHtmlMotionClip } from './html-motion-clips.js';
import { blobToBase64 } from './export.js';
import { loadCreativeAssets } from './library.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

function canvasOpenCreativeUpload() {
  const input = document.getElementById('canvas-creative-upload-input');
  if (!input) {
    showToast('Upload control is not available yet', '', 'error');
    return;
  }
  input.value = '';
  input.click();
}

async function loadCreativeImageDimensions(source) {
  try {
    const img = await loadCreativeImageElement(source);
    return {
      width: Math.max(1, Number(img.naturalWidth) || Number(img.width) || 1),
      height: Math.max(1, Number(img.naturalHeight) || Number(img.height) || 1),
    };
  } catch {
    return { width: 1, height: 1 };
  }
}

function getCreativeUploadedImageCanvasSize(dims) {
  const naturalW = Math.max(1, Math.round(Number(dims?.width) || 1));
  const naturalH = Math.max(1, Math.round(Number(dims?.height) || 1));
  const maxSide = Math.max(naturalW, naturalH);
  if (maxSide <= 96) {
    const cell = maxSide <= 8 ? 40 : maxSide <= 16 ? 28 : maxSide <= 32 ? 18 : 10;
    return {
      width: Math.max(64, Math.round(naturalW * cell)),
      height: Math.max(64, Math.round(naturalH * cell)),
      scale: cell,
    };
  }
  return {
    width: naturalW,
    height: naturalH,
    scale: 1,
  };
}

function buildCreativeUploadedImageScene(source, dims, filename = '') {
  const canvasSize = getCreativeUploadedImageCanvasSize(dims);
  const imageId = `uploaded_background_${Date.now().toString(36)}`;
  return createSceneDocument({
    width: canvasSize.width,
    height: canvasSize.height,
    background: '#ffffff',
    durationMs: 12000,
    frameRate: 60,
    selectedId: imageId,
    elements: [{
      id: imageId,
      type: 'image',
      x: 0,
      y: 0,
      width: canvasSize.width,
      height: canvasSize.height,
      rotation: 0,
      opacity: 1,
      locked: false,
      visible: true,
      zIndex: 0,
      meta: {
        source,
        fit: 'cover',
        radius: 0,
        role: 'uploaded_background',
        uploadName: filename || '',
        naturalWidth: Math.max(1, Math.round(Number(dims?.width) || 1)),
        naturalHeight: Math.max(1, Math.round(Number(dims?.height) || 1)),
        canvasScale: canvasSize.scale,
        isCanvasBackground: true,
      },
    }],
  });
}

async function canvasHandleCreativeUploadInput(input) {
  const file = input?.files?.[0];
  if (!file) return;
  if (!String(file.type || '').startsWith('image/')) {
    showToast('Please choose an image file', file.name || '', 'error');
    return;
  }
  try {
    await ensureCreativeFeatureRuntime();
    const sid = getCurrentChatModeSessionId() || window.activeChatSessionId || window.agentSessionId || 'default';
    if (normalizeCreativeMode(window.currentCreativeMode) !== 'image') {
      const savedMode = await persistCreativeMode(sid, 'image');
      applySessionCreativeMode(sid, savedMode, { autoOpen: true });
    }
    ensureCreativeSceneForMode(window.currentCreativeMode);
    const base64 = await blobToBase64(file);
    const uploadRes = await fetch('/api/canvas/upload-binary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name || `creative-upload-${Date.now()}.png`,
        base64,
        mimeType: file.type || 'image/png',
      }),
    });
    const uploadData = await uploadRes.json().catch(() => ({}));
    if (!uploadRes.ok || uploadData.success === false) {
      throw new Error(String(uploadData?.error || `HTTP ${uploadRes.status}`));
    }
    let source = uploadData.absPath || uploadData.relPath;
    try {
      const importRes = await fetch('/api/canvas/creative-assets/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: sid,
          root: canvasProjectRoot || '',
          source,
          tags: ['upload', 'image'],
          copy: true,
        }),
      });
      const importData = await importRes.json().catch(() => ({}));
      if (importRes.ok && importData.success !== false && importData.asset) {
        source = importData.asset.path || importData.asset.absPath || source;
      }
    } catch {
      // The uploaded workspace path is still usable even if asset indexing fails.
    }
    const dims = await loadCreativeImageDimensions(source);
    const nextDoc = buildCreativeUploadedImageScene(source, dims, file.name || '');
    assignCreativeHtmlMotionClip(null);
    setCreativeSceneDoc(nextDoc, { render: false, recordHistory: true, persist: false });
    setCreativeSelection(nextDoc.selectedId || nextDoc.elements[0]?.id || null, { render: false, persist: false });
    assignCreativeInspectorTab('layers');
    renderCreativeWorkspace();
    persistActiveChat();
    loadCreativeAssets({ force: true }).catch(() => {});
    showToast('Image opened as canvas', file.name || 'Image uploaded', 'success');
    addProcessEntry('info', `Opened uploaded image as the Image canvas: ${file.name || source}`);
  } catch (err) {
    showToast('Upload failed', String(err?.message || err || 'Could not upload image.'), 'error');
  } finally {
    if (input) input.value = '';
  }
}
window.canvasOpenCreativeUpload = canvasOpenCreativeUpload;
window.canvasHandleCreativeUploadInput = canvasHandleCreativeUploadInput;
