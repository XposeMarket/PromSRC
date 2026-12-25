// Hyperframes clips in a scene.
import { showToast } from '../../../utils.js';
import { assignCreativeSceneDoc, creativeSceneDoc, creativeSelectedId } from './scene-state.js';
import { applySceneGraphOps } from './scene-graph.js';
import { ensureHyperframesFeature, hyperframesFeature } from './feature-loaders.js';
import { createVideoCompositionFromActiveClip, persistCompositionState, setCreativeComposition } from './composition.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';

let hyperframesControllerSyncToken = 0;

export function applyHyperframesExtractionToElement(live, extraction = {}, html = null) {
  if (!live) return;
  const meta = { ...(live.meta || {}) };
  if (typeof html === 'string') meta.html = html;
  if (Array.isArray(extraction.layers)) meta.layers = extraction.layers;
  if (Array.isArray(extraction.tracks)) meta.tracks = extraction.tracks;
  if (Array.isArray(extraction.slots)) meta.slots = extraction.slots;
  if (Array.isArray(extraction.variableBindings)) meta.variableBindings = extraction.variableBindings;
  if (Array.isArray(extraction.variables)) meta.variables = extraction.variables;
  if (typeof extraction.compositionId === 'string' && extraction.compositionId) meta.compositionId = extraction.compositionId;
  if (Number.isFinite(Number(extraction.durationMs))) meta.durationMs = Math.max(100, Number(extraction.durationMs));
  if (typeof extraction.advancedBlock === 'boolean') meta.advancedBlock = extraction.advancedBlock;
  if (Array.isArray(extraction.warnings)) meta.warnings = extraction.warnings;
  if (Array.isArray(extraction.assets)) meta.assets = extraction.assets;
  if (extraction.ingest && typeof extraction.ingest === 'object') meta.ingest = extraction.ingest;
  live.meta = { ...meta, dirty: false };
}

export function syncHyperframesControllers(stage) {
  if (!stage) return;
  const requestToken = ++hyperframesControllerSyncToken;
  if (!stage.querySelector('[data-hyperframes-mount]')) {
    hyperframesFeature?.syncControllers(stage);
    return;
  }
  ensureHyperframesFeature()
    .then((feature) => {
      if (requestToken !== hyperframesControllerSyncToken) return;
      feature.syncControllers(document.getElementById('canvas-creative-stage') || stage);
    })
    .catch((error) => console.warn('Could not load HyperFrames workspace', error));
}

window.canvasOpenHyperframesCatalog = function () {
  return ensureHyperframesFeature()
    .then((feature) => feature.openCatalog())
    .catch((error) => showToast({ message: `Could not load HyperFrames catalog: ${error?.message || error}`, kind: 'error' }));
};

export function renderHyperframesInspector(selected) {
  if (hyperframesFeature) return hyperframesFeature.renderInspector(selected);
  ensureHyperframesFeature()
    .then(() => {
      if (getHyperframesElementById(selected?.id) && creativeSelectedId === selected?.id) {
        renderCreativeWorkspace({ skipStageRender: true });
      }
    })
    .catch((error) => console.warn('Could not load HyperFrames inspector', error));
  return '<div style="padding:12px 16px;color:#a8a29e;font-size:11px">Loading HyperFrames controls…</div>';
}

function callHyperframesAction(method, ...args) {
  return ensureHyperframesFeature()
    .then((feature) => feature[method](...args))
    .catch((error) => showToast({ message: `Could not load HyperFrames tools: ${error?.message || error}`, kind: 'error' }));
}

window.canvasToggleHyperframesStudio = (elementId) => callHyperframesAction('toggleStudio', elementId);
window.canvasHyperframesEditLayer = (elementId, layerElementId, kind) => callHyperframesAction('editLayer', elementId, layerElementId, kind);
window.canvasHyperframesPatchFromSlot = (input) => callHyperframesAction('patchFromSlot', input);
window.canvasHyperframesPatchFromVariable = (input) => callHyperframesAction('patchFromVariable', input);

export function getHyperframesElementById(elementId) {
  return creativeSceneDoc.elements.find((element) => element.id === elementId && element.type === 'hyperframes') || null;
}

export function ensureHyperframesElementSourceHtml(element) {
  return ensureHyperframesFeature().then((feature) => feature.ensureElementSourceHtml(element));
}

window.canvasRefreshHyperframesClip = (elementId) => callHyperframesAction('refreshClip', elementId);
window.canvasLintHyperframesClip = (elementId) => callHyperframesAction('lintClip', elementId);
window.canvasQaHyperframesClip = (elementId) => callHyperframesAction('qaClip', elementId);
window.canvasExportHyperframesClip = (elementId, format = 'mp4') => callHyperframesAction('exportClip', elementId, format);

export function insertHyperframesClip({ html, item, durationMs, compositionId, advancedBlock, modal, importResult = null, extraction = null }) {
  try {
    const extracted = extraction && typeof extraction === 'object' ? extraction : {};
    const ingest = importResult?.ingest && typeof importResult.ingest === 'object' ? importResult.ingest : null;
    const op = {
      type: 'add',
      element: {
        type: 'hyperframes',
        x: 80,
        y: 80,
        width: 1080,
        height: 1920,
        meta: {
          html, compositionId,
          advancedBlock: !!advancedBlock,
          durationMs: Number(durationMs) || 6000,
          catalogId: item?.id || null,
          sourceFormat: 'hyperframes',
          layers: Array.isArray(extracted.layers) ? extracted.layers : [],
          tracks: Array.isArray(extracted.tracks) ? extracted.tracks : [],
          slots: Array.isArray(extracted.slots) ? extracted.slots : [],
          variableBindings: Array.isArray(extracted.variableBindings) ? extracted.variableBindings : [],
          variables: Array.isArray(extracted.variables) ? extracted.variables : {},
          assets: Array.isArray(importResult?.assets) ? importResult.assets : [],
          warnings: Array.isArray(importResult?.warnings) ? importResult.warnings : [],
          ingest,
        },
      },
    };
    assignCreativeSceneDoc(applySceneGraphOps(creativeSceneDoc, [op]));
    const inserted = [...(creativeSceneDoc.elements || [])].reverse().find((element) => element?.type === 'hyperframes' && element?.meta?.compositionId === compositionId);
    setCreativeComposition(createVideoCompositionFromActiveClip({ scene: creativeSceneDoc, hyperframesClip: inserted || null }));
    persistCompositionState();
    if (modal) modal.remove();
    renderCreativeWorkspace();
    showToast({ message: `Inserted ${item?.name || 'HyperFrames clip'}`, kind: 'success' });
  } catch (err) {
    showToast({ message: `Failed to insert: ${err?.message || err}`, kind: 'error' });
  }
}
