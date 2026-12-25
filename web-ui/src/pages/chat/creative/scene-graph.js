// Lazy scene graph facade: scene documents, operations, presets and layout checks.
import { createDormantSceneDocument, loadCreativeSceneGraph } from '../../../features/chat/optional/creative-scene-runtime.js';
import { assignCreativeSceneDoc, creativeSceneDoc } from './scene-state.js';

let creativeSceneGraph = null;
export let CREATIVE_LIBRARY_PACKS = [];
export let CREATIVE_SIZE_PRESETS = {};
export let CREATIVE_STYLE_PRESETS = [];

function requireCreativeSceneGraph(name) {
  if (!creativeSceneGraph) throw new Error(`Creative scene feature is not ready (${name}).`);
  return creativeSceneGraph[name];
}

export function createSceneDocument(input = {}) {
  return creativeSceneGraph
    ? creativeSceneGraph.createSceneDocument(input)
    : createDormantSceneDocument(input);
}

export function applySceneGraphOps(...args) { return requireCreativeSceneGraph('applySceneGraphOps')(...args); }
export function executeSceneGraphOps(...args) { return requireCreativeSceneGraph('executeSceneGraphOps')(...args); }
export function buildSceneSelectionContext(...args) { return requireCreativeSceneGraph('buildSceneSelectionContext')(...args); }
export function parseCreativeOpsFromText(...args) { return requireCreativeSceneGraph('parseCreativeOpsFromText')(...args); }
export function getCreativePatchInstruction(...args) { return requireCreativeSceneGraph('getCreativePatchInstruction')(...args); }
export function resolveElementAtTime(...args) { return requireCreativeSceneGraph('resolveElementAtTime')(...args); }
export function measureTextBlock(...args) { return requireCreativeSceneGraph('measureTextBlock')(...args); }
export function buildTextFontSpec(...args) { return requireCreativeSceneGraph('buildTextFontSpec')(...args); }
export function getCreativeElementLibrary(...args) { return creativeSceneGraph ? creativeSceneGraph.getCreativeElementLibrary(...args) : {}; }
export function getCreativeAnimationPresetCatalog(...args) { return creativeSceneGraph ? creativeSceneGraph.getCreativeAnimationPresetCatalog(...args) : []; }
export function getEnabledCreativeLibraryIds(...args) { return creativeSceneGraph ? creativeSceneGraph.getEnabledCreativeLibraryIds(...args) : []; }
export function getCreativeLibraryPackCatalog(...args) { return creativeSceneGraph ? creativeSceneGraph.getCreativeLibraryPackCatalog(...args) : []; }
export function setCreativeLibraryRuntimePacks(...args) { return creativeSceneGraph ? creativeSceneGraph.setCreativeLibraryRuntimePacks(...args) : []; }
export function validateCreativeSceneLayout(...args) {
  return creativeSceneGraph
    ? creativeSceneGraph.validateCreativeSceneLayout(...args)
    : { valid: true, issues: [], errors: [], warnings: [], issueCount: 0, errorCount: 0, warnCount: 0 };
}

export async function hydrateCreativeSceneGraph() {
  if (creativeSceneGraph) return creativeSceneGraph;
  const module = await loadCreativeSceneGraph();
  creativeSceneGraph = module;
  CREATIVE_LIBRARY_PACKS = module.CREATIVE_LIBRARY_PACKS;
  CREATIVE_SIZE_PRESETS = module.CREATIVE_SIZE_PRESETS;
  CREATIVE_STYLE_PRESETS = module.CREATIVE_STYLE_PRESETS;
  assignCreativeSceneDoc(module.createSceneDocument(creativeSceneDoc || window.prometheusCreativeScene || {}));
  window.prometheusCreativeScene = creativeSceneDoc;
  if (window.prometheusCreativeCore) {
    Object.assign(window.prometheusCreativeCore, {
      elementLibrary: module.getCreativeElementLibrary(),
      libraryPacks: module.getCreativeLibraryPackCatalog(),
      enabledLibraryIds: module.getEnabledCreativeLibraryIds([]),
      sizePresets: module.CREATIVE_SIZE_PRESETS,
    });
  }
  return module;
}
if (window.prometheusCreativeScene === undefined) window.prometheusCreativeScene = createSceneDocument();
if (window.prometheusCreativeCore === undefined) {
  window.prometheusCreativeCore = {
    elementLibrary: getCreativeElementLibrary(),
    libraryPacks: getCreativeLibraryPackCatalog(),
    enabledLibraryIds: getEnabledCreativeLibraryIds([]),
    sizePresets: CREATIVE_SIZE_PRESETS,
    createSceneDocument,
    applySceneGraphOps,
    executeSceneGraphOps,
    buildSceneSelectionContext,
    resolveElementAtTime,
    setRuntimeLibraryPacks: setCreativeLibraryRuntimePacks,
  };
}
