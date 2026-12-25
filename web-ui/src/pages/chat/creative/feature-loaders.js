// Lazy loading for exporters, render clients and Hyperframes.
import { api } from '../../../api.js';
import { showToast } from '../../../utils.js';
import {
  createCreativeExportAudioSession, creativeSceneDoc, creativeSelectedId, creativeTimelineMs, formatCreativeTimelineTime,
  getCreativeAudioTrackConfig, getStructuredCreativeModeLabel, hasCreativeAudioTrack, isCreativePlaybackActive,
  isStructuredCreativeMode, playCreativePlayback, restoreCreativeSnapshot, setCreativeInspectorTab, setCreativeTimelinePosition,
  stopCreativePlayback,
} from './scene-state.js';
import { createSceneDocument, hydrateCreativeSceneGraph } from './scene-graph.js';
import { addProcessEntry } from '../runtime.js';
import { applySessionCreativeMode, normalizeCreativeMode } from './mode.js';
import { applyHyperframesExtractionToElement, getHyperframesElementById, insertHyperframesClip } from './hyperframes.js';
import { persistActiveChat } from '../session/session-switch.js';
import { generateSessionId, setAgentSessionId } from '../session/session-store.js';
import { canvasProjectRoot, setCanvasProjectState } from '../canvas/project.js';
import { canvasDownloadFile } from '../canvas/workspace-files.js';
import { creativeFabricLastRenderPromise, isCreativeFabricRendererAvailable, syncCreativeVideoElementsToTimeline } from './fabric-stage.js';
import { getCreativeTimelineDurationMs, getCreativeTimelineFrameRate } from './stage-gestures.js';
import {
  blobToBase64, creativeActiveExport, downloadBlob, ensureCreativeStorageRootVisible, getActiveCreativeSessionId,
  getCreativeArtifactStem, getCreativeExportBaseName, getCreativeWorkspaceLabel, isCreativeExportActive,
  persistCreativeExportBundle, persistCreativeSceneSnapshot, refreshCreativeExportChrome, renderCreativeExportCanvas,
  setCreativeActiveExport, setCreativeExportUiStamp,
} from './export.js';
import { loadCreativeAssets, loadCreativeLibraries } from './library.js';
import { getCreativeRenderJobEntry, mergeCreativeRenderJobEntry } from './render-jobs.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import { renderCreativeWorkspace } from './workspace-legacy.js';
import { loadCreativeWorkspaceRuntime } from './studio-view.js';

export let creativeFeatureRuntime = null;
let creativeFeatureRuntimePromise = null;
export let creativeRenderJobClient = null;
export let creativeMotionTemplateClient = null;
export let creativeExportEngine = null;
export let creativeRenderWorkerController = null;
export let hyperframesFeature = null;
let hyperframesFeaturePromise = null;

export function ensureCreativeFeatureRuntime() {
  if (creativeFeatureRuntime) return Promise.resolve(creativeFeatureRuntime);
  if (!creativeFeatureRuntimePromise) {
    window.__PROM_CREATIVE_FEATURE_RUNTIME_STATE = 'loading';
    creativeFeatureRuntimePromise = Promise.all([
      hydrateCreativeSceneGraph(),
      import('../../../components/creative/featureRuntime.js'),
      loadCreativeWorkspaceRuntime(),
    ])
      .then(([, runtime]) => {
        creativeFeatureRuntime = runtime;
        initializeCreativeFeatureClients(runtime);
        window.__PROM_CREATIVE_FEATURE_RUNTIME_STATE = 'ready';
        return runtime;
      })
      .catch((error) => {
        creativeFeatureRuntime = null;
        creativeFeatureRuntimePromise = null;
        window.__PROM_CREATIVE_FEATURE_RUNTIME_STATE = 'error';
        throw error;
      });
  }
  return creativeFeatureRuntimePromise;
}

export function requireCreativeFeatureRuntime() {
  if (!creativeFeatureRuntime) {
    throw new Error('Creative workspace is still loading.');
  }
  return creativeFeatureRuntime;
}

export function ensureHyperframesFeature() {
  if (hyperframesFeature) return Promise.resolve(hyperframesFeature);
  if (!hyperframesFeaturePromise) {
    hyperframesFeaturePromise = ensureCreativeFeatureRuntime()
      .then((runtime) => runtime.loadHyperframesFeature({
        api,
        getScene: () => creativeSceneDoc,
        getElementById: (elementId) => getHyperframesElementById(elementId),
        getSelectedId: () => creativeSelectedId,
        applyExtractionToElement: applyHyperframesExtractionToElement,
        renderWorkspace: (options) => renderCreativeWorkspace(options),
        persistActiveChat,
        downloadFile: (path, name) => canvasDownloadFile(path, name),
        getFrameRate: () => Number(creativeSceneDoc?.frameRate) || 60,
        setActiveExport: (value) => { setCreativeActiveExport(value || null); },
        onInsertHyperframesClip: (payload) => insertHyperframesClip(payload),
        showToast,
      }))
      .then((feature) => {
        hyperframesFeature = feature;
        return feature;
      })
      .catch((error) => {
        hyperframesFeature = null;
        hyperframesFeaturePromise = null;
        throw error;
      });
  }
  return hyperframesFeaturePromise;
}


function initializeCreativeFeatureClients(runtime) {
  if (creativeRenderJobClient && creativeMotionTemplateClient && creativeExportEngine && creativeRenderWorkerController) return;

  creativeRenderJobClient = runtime.createCreativeRenderJobClient({
    getSessionId: () => getActiveCreativeSessionId(),
    getRoot: () => normalizeCanvasPath(canvasProjectRoot || ''),
    getMode: () => window.currentCreativeMode,
    getSceneDoc: () => creativeSceneDoc,
    normalizeMode: (mode) => normalizeCreativeMode(mode),
    isStructuredMode: (mode) => isStructuredCreativeMode(mode),
    ensureStorageRootVisible: (data, mode) => ensureCreativeStorageRootVisible(data, mode),
    mergeJobEntry: (entry, options = {}) => mergeCreativeRenderJobEntry(entry, options),
    blobToBase64,
    loadCreativeAssets,
    persistCreativeExportBundle,
    persistCreativeSceneSnapshot,
    getArtifactStem: (mode) => getCreativeArtifactStem(mode),
    buildArtifactTimestamp: () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}-${String(d.getHours()).padStart(2,'0')}${String(d.getMinutes()).padStart(2,'0')}${String(d.getSeconds()).padStart(2,'0')}`; },
    getStructuredModeLabel: (mode) => getStructuredCreativeModeLabel(mode),
    addProcessEntry,
  });

  creativeMotionTemplateClient = runtime.createCreativeMotionTemplateClient({
    getSessionId: () => getActiveCreativeSessionId(),
    getCreativeStorageRoot: () => normalizeCanvasPath(canvasProjectRoot || ''),
  });

  creativeExportEngine = runtime.createCreativeExportEngine({
    normalizeMode: (mode) => normalizeCreativeMode(mode),
    getMode: () => window.currentCreativeMode,
    isExportActive: (format = '') => isCreativeExportActive(format),
    showToast,
    getTimelineDurationMs: () => getCreativeTimelineDurationMs(),
    getTimelineFrameRate: () => getCreativeTimelineFrameRate(),
    getSceneDoc: () => creativeSceneDoc,
    hasAudioTrack: () => hasCreativeAudioTrack(),
    isPlaybackActive: () => isCreativePlaybackActive(),
    stopPlayback: (options = {}) => stopCreativePlayback(options),
    playPlayback: () => playCreativePlayback(),
    getTimelineMs: () => creativeTimelineMs,
    getActiveExport: () => creativeActiveExport,
    setActiveExport: (value) => { setCreativeActiveExport(value || null); },
    renderWorkspace: () => renderCreativeWorkspace(),
    syncVideoElements: (options = {}) => syncCreativeVideoElementsToTimeline(options),
    persistActiveChat: () => persistActiveChat(),
    addProcessEntry,
    getStructuredModeLabel: (mode) => getStructuredCreativeModeLabel(mode),
    renderExportCanvas: (format) => renderCreativeExportCanvas(format),
    createCreativeRenderJob: (options = {}) => creativeRenderJobClient.createCreativeRenderJob(options),
    reportCreativeRenderJobProgress: (jobId, payload = {}, options = {}) => creativeRenderJobClient.reportCreativeRenderJobProgress(jobId, payload, options),
    clearCreativeRenderJobReportState: (jobId) => creativeRenderJobClient.clearCreativeRenderJobReportState(jobId),
    createCreativeExportAudioSession: (track, durationMs) => createCreativeExportAudioSession(track, durationMs),
    refreshExportChrome: (patch = {}, options = {}) => refreshCreativeExportChrome(patch, options),
    finalizeCreativeRenderJobBundle: (payload) => creativeRenderJobClient.finalizeCreativeRenderJobBundle(payload),
    persistCreativeExportBundle,
    downloadBlob,
    getExportBaseName: (format) => getCreativeExportBaseName(format),
    formatTimelineTime: (ms) => formatCreativeTimelineTime(ms),
    setTimelinePosition: (value, options = {}) => setCreativeTimelinePosition(value, options),
    isFabricRendererAvailable: (mode) => isCreativeFabricRendererAvailable(mode),
    getFabricRenderPromise: () => creativeFabricLastRenderPromise,
    resetExportUiStamp: () => { setCreativeExportUiStamp(0); },
    getAudioTrackConfig: (doc) => getCreativeAudioTrackConfig(doc),
    getRenderJobEntryById: (jobId) => getCreativeRenderJobEntry(jobId),
  });

  creativeRenderWorkerController = runtime.createCreativeRenderWorkerController({
    generateSessionId,
    setAgentSessionId,
    getSessionId: () => getActiveCreativeSessionId(),
    normalizeMode: (mode) => normalizeCreativeMode(mode),
    fetchCreativeRenderJobForWorker: (jobId, sessionId) => creativeRenderJobClient.fetchCreativeRenderJobForWorker(jobId, sessionId),
    reportCreativeRenderJobProgress: (jobId, payload = {}, options = {}) => creativeRenderJobClient.reportCreativeRenderJobProgress(jobId, payload, options),
    clearCreativeRenderJobReportState: (jobId) => creativeRenderJobClient.clearCreativeRenderJobReportState(jobId),
    mergeJobEntry: (entry, options = {}) => mergeCreativeRenderJobEntry(entry, options),
    applySessionCreativeMode,
    setCanvasProjectState,
    getCreativeWorkspaceLabel: (mode) => getCreativeWorkspaceLabel(mode),
    setInspectorTab: (tab, options = {}) => setCreativeInspectorTab(tab, options),
    createSceneDocument,
    restoreCreativeSnapshot,
    ensureCreativeStorageRootVisible,
    loadCreativeLibraries,
    renderCreativeWorkspace,
    waitForCreativeExportPaint: (frames = 1) => creativeExportEngine.waitForCreativeExportPaint(frames),
    exportCreativeVideoGif: (options = {}) => creativeExportEngine.exportCreativeVideoGif(options),
    exportCreativeVideoRecording: (format = 'webm', options = {}) => creativeExportEngine.exportCreativeVideoRecording(format, options),
  });
}
