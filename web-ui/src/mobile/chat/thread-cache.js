// Local transcript cache: compaction, size budget, save and load.
import { MOBILE_CHAT_SESSION_ID, buildMobileVisionPreviewUrl } from '../mobile-api.js';
import {
  PM_MOBILE_THREAD_CACHE_ENTRY_CHAR_BUDGET, PM_MOBILE_THREAD_CACHE_KEY, PM_MOBILE_THREAD_CACHE_LEGACY_KEY,
  PM_MOBILE_THREAD_CACHE_MAX, PM_MOBILE_THREAD_CACHE_SESSION_MAX, PM_MOBILE_THREAD_CACHE_TOTAL_CHAR_BUDGET, __pmChat, mobileThreadCacheKey,
} from './state.js';
import { _isMobileMessageCacheable } from './history/server-mapping.js';
import { _mobileThreadLooksRoleGrouped } from './history/dedupe.js';
import { _mobileAssistantHasVisibleAnswer } from './history/merge.js';
import { _isMobileTransientReasoningTraceEntry, _mobileDurableReasoningEntries } from './trace/live-trace.js';
import { _scheduleMobileSessionFreshnessRefresh } from './history/session-events.js';
import { _normalizeMobileVoiceWorkgroup } from './worker-deck.js';
import { _mobileChatRendererInvoke } from './renderer-bridge.js';

// ── Thread skeleton cache (instant cold-open render) ─────────────────────────
// This is deliberately a compact render skeleton, not a second durable history.
// The gateway remains authoritative and replaces/merges it immediately on open.
function _compactMobileThreadCacheMedia(items) {
  return (Array.isArray(items) ? items : []).slice(-12).map((item) => {
    if (!item || typeof item !== 'object') return null;
    const path = String(item.path || item.workspacePath || item.relPath || item.rel_path || item.filePath || '').trim();
    const rawUrl = String(item.url || item.src || item.imageUrl || item.productUrl || '').trim();
    const url = rawUrl && !/^data:/i.test(rawUrl) ? rawUrl : '';
    return {
      kind: String(item.kind || item.type || '').trim() || undefined,
      name: String(item.name || item.file_name || item.title || '').trim() || undefined,
      mimeType: String(item.mimeType || item.mime_type || '').trim() || undefined,
      path: path || undefined,
      url: url || undefined,
      productUrl: String(item.productUrl || '').trim() || undefined,
    };
  }).filter((item) => item && (item.path || item.url || item.name || item.productUrl));
}

function _compactMobileThreadCacheFileChanges(value) {
  return _mobileChatRendererInvoke('compactFileChanges', [value]);
}

function _hasMobileFileChanges(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value.files) && value.files.length > 0) return true;
  return Array.isArray(value.groups) && value.groups.some((group) => {
    const payload = group?.fileChanges && typeof group.fileChanges === 'object' ? group.fileChanges : group;
    return Array.isArray(payload?.files) && payload.files.length > 0;
  });
}

function _compactMobileThreadCacheValue(value, limit = 1800) {
  if (value == null || value === '') return undefined;
  if (typeof value === 'string') return value.slice(0, limit);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  try {
    const clone = JSON.parse(JSON.stringify(value));
    return JSON.stringify(clone).length <= limit ? clone : undefined;
  } catch {
    return undefined;
  }
}

function _compactMobileThreadCacheExtra(value) {
  if (!value || typeof value !== 'object') return undefined;
  const compact = {};
  const keys = [
    'event', 'source', 'visibility', 'action', 'toolName', 'toolCallId', 'tool_call_id',
    'callId', 'eventKey', 'streamId', 'seq', 'stepNum', 'status', 'ok', 'durationMs',
    'message', 'progress', 'error', 'args', 'result', 'output', 'summary', 'phase',
    'mode', 'reason', 'synthetic', 'actor',
  ];
  for (const key of keys) {
    const next = _compactMobileThreadCacheValue(value[key], key === 'result' || key === 'output' || key === 'summary' ? 4200 : 1200);
    if (next !== undefined) compact[key] = next;
  }
  return Object.keys(compact).length ? compact : undefined;
}

function _compactMobileThreadCacheActivity(activity) {
  if (!activity || typeof activity !== 'object') return undefined;
  const compact = {};
  const keys = [
    'kind', 'callId', 'action', 'key', 'family', 'countNoun', 'target', 'status', 'ok',
    'progress', 'result', 'durationMs', 'startedAt', 'updatedAt', 'technicalName',
    'activityId', 'resultAttached', 'eventKey', 'streamId', 'seq', 'stepNum', 'diffPreview',
  ];
  for (const key of keys) {
    const next = _compactMobileThreadCacheValue(activity[key], key === 'result' || key === 'diffPreview' ? 4200 : 1200);
    if (next !== undefined) compact[key] = next;
  }
  const args = _compactMobileThreadCacheValue(activity.args, 2200);
  if (args !== undefined) compact.args = args;
  if (activity.terminal && typeof activity.terminal === 'object') {
    const terminal = _compactMobileThreadCacheValue({
      runId: activity.terminal.runId,
      state: activity.terminal.state,
      output: String(activity.terminal.output || '').slice(-12000),
      sequence: activity.terminal.sequence,
      exitCode: activity.terminal.exitCode,
      durationMs: activity.terminal.durationMs,
    }, 15000);
    if (terminal) compact.terminal = terminal;
  }
  return Object.keys(compact).length ? compact : undefined;
}

function _compactMobileThreadCachePreview(preview, fallbackDataUrl = '') {
  const source = preview && typeof preview === 'object' ? preview : {};
  const rawDataUrl = String(source.dataUrl || fallbackDataUrl || '').trim();
  const dataUrl = buildMobileVisionPreviewUrl(rawDataUrl);
  if (!dataUrl) return undefined;
  // Keep reconnect snapshots bounded and never persist a truncated data URL.
  // Route-backed desktop/canvas previews are small; browser capture data URLs
  // are retained only when they can fit as a complete image in the cache.
  if (/^data:image\//i.test(dataUrl) && dataUrl.length > 180_000) return undefined;
  const compact = {
    dataUrl,
    mimeType: String(source.mimeType || '').trim() || undefined,
    width: Number(source.width || 0) || undefined,
    height: Number(source.height || 0) || undefined,
    screenshotId: String(source.screenshotId || '').trim() || undefined,
    capturedAt: Number(source.capturedAt || 0) || undefined,
    title: String(source.title || '').trim() || undefined,
    artifactKind: String(source.artifactKind || '').trim() || undefined,
    previewId: String(source.previewId || '').trim() || undefined,
    generationId: String(source.generationId || '').trim() || undefined,
    workspacePath: String(source.workspacePath || '').trim() || undefined,
    cacheKey: String(source.cacheKey || '').trim() || undefined,
  };
  return Object.fromEntries(Object.entries(compact).filter(([, value]) => value !== undefined));
}

function _compactMobileThreadCacheTrace(entries, limit = 180) {
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => !_isMobileTransientReasoningTraceEntry(entry))
    .slice(-limit)
    .map((entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const text = String(entry.text || entry.content || entry.message || '').slice(0, 4200);
    const extra = _compactMobileThreadCacheExtra(entry.extra);
    const activity = _compactMobileThreadCacheActivity(entry.activity);
    const preview = _compactMobileThreadCachePreview(entry.preview, entry.dataUrl);
    const compact = {
      id: String(entry.id || '').trim() || undefined,
      type: String(entry.type || entry.kind || 'event').trim() || 'event',
      text,
      status: String(entry.status || entry.extra?.status || '').trim() || undefined,
      summary: String(entry.summary || entry.extra?.summary || '').slice(0, 4200).trim() || undefined,
      ts: Number(entry.ts || entry.timestamp || 0) || undefined,
      time: String(entry.time || '').trim() || undefined,
      endTs: Number(entry.endTs || 0) || undefined,
      ...(extra ? { extra } : {}),
      ...(activity ? { activity } : {}),
      ...(preview ? { preview } : {}),
    };
    return compact;
    }).filter((entry) => entry && (entry.text || entry.activity || entry.extra));
}

function _compactMobileThreadCacheProcess(entries, limit = 10) {
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => !_isMobileTransientReasoningTraceEntry(entry))
    .slice(-limit)
    .map((entry) => ({
    id: String(entry?.id || '').trim() || undefined,
    _key: String(entry?._key || '').trim() || undefined,
    type: String(entry?.type || entry?.kind || 'event').trim() || 'event',
    text: String(entry?.text || entry?.content || entry?.message || '').slice(0, 900),
    content: String(entry?.content || entry?.text || entry?.message || '').slice(0, 900),
    toolName: String(entry?.toolName || entry?.action || entry?.name || '').trim() || undefined,
    summary: String(entry?.summary || entry?.extra?.summary || '').slice(0, 4200).trim() || undefined,
    timestamp: Number(entry?.timestamp || entry?.t || entry?.ts || 0) || undefined,
    time: String(entry?.time || '').trim() || undefined,
    status: String(entry?.status || '').trim() || undefined,
    extra: _compactMobileThreadCacheExtra(entry?.extra),
    })).filter((entry) => entry.text || entry.content || entry.toolName);
}

function _compactMobileThreadCacheWorkgroup(value) {
  const workgroup = _normalizeMobileVoiceWorkgroup(value);
  if (!workgroup) return undefined;
  return {
    ...workgroup,
    workers: workgroup.workers.map((worker) => ({
      ...worker,
      prompt: String(worker.prompt || '').slice(0, 500),
      finalResult: String(worker.finalResult || '').slice(0, 1000),
      completedSteps: (worker.completedSteps || []).slice(-12),
      processEntries: _compactMobileThreadCacheProcess(worker.processEntries, 8),
    })),
  };
}

function _compactMobileThreadCacheMessage(m) {
  const content = String(m?.content || m?.body?.text || '');
  const bodyAttachments = _compactMobileThreadCacheMedia(m?.body?.attachments);
  const attachmentPreviews = _compactMobileThreadCacheMedia(m?.attachmentPreviews);
  const compact = {
    role: m?.role,
    messageId: String(m?.messageId || '').trim() || undefined,
    messageKind: String(m?.messageKind || '').trim() || undefined,
    compactStatus: String(m?.compactStatus || '').trim() || undefined,
    timestamp: Number(m?.timestamp || 0) || 0,
    time: String(m?.time || '').trim() || undefined,
    streaming: m?.streaming === true,
    _pmFinalReceived: m?._pmFinalReceived === true || undefined,
    _pmBackgroundImageGeneration: m?._pmBackgroundImageGeneration === true || undefined,
    content,
    body: {
      text: String(m?.body?.text || content),
      sender: String(m?.body?.sender || ''),
      source: String(m?.body?.source || '').trim() || undefined,
      attachments: bodyAttachments.length ? bodyAttachments : undefined,
      selectedSkillRefs: Array.isArray(m?.body?.selectedSkillRefs) ? m.body.selectedSkillRefs.slice(-8) : undefined,
    },
    attachmentPreviews: attachmentPreviews.length ? attachmentPreviews : undefined,
    processEntries: _compactMobileThreadCacheProcess(m?.processEntries, m?.streaming ? 16 : 8),
    liveTraceEntries: _compactMobileThreadCacheTrace(m?.liveTraceEntries, m?.streaming ? 300 : 180),
    workStartedAt: Number(m?.workStartedAt || 0) || undefined,
    workEndedAt: Number(m?.workEndedAt || 0) || undefined,
    workDurationMs: Number.isFinite(Number(m?.workDurationMs)) ? Number(m.workDurationMs) : undefined,
    suppressWorkTimer: m?.suppressWorkTimer === true || undefined,
    _clientRequestId: String(m?._clientRequestId || '').trim() || undefined,
    source: String(m?.source || '').trim() || undefined,
    channelLabel: String(m?.channelLabel || '').trim() || undefined,
    workflowGroupId: String(m?.workflowGroupId || '').trim() || undefined,
    workflowPart: String(m?.workflowPart || '').trim() || undefined,
    workflowLabel: String(m?.workflowLabel || '').trim() || undefined,
    workflowBoundarySeq: Number.isFinite(Number(m?.workflowBoundarySeq)) ? Number(m.workflowBoundarySeq) : undefined,
    workflowStreamId: String(m?.workflowStreamId || '').trim() || undefined,
    voiceAgentWorkerHandoff: m?.voiceAgentWorkerHandoff === true || undefined,
    voiceWorkgroup: _compactMobileThreadCacheWorkgroup(m?.voiceWorkgroup),
    generatedImages: _compactMobileThreadCacheMedia(m?.generatedImages),
    generatedVideos: _compactMobileThreadCacheMedia(m?.generatedVideos),
    files: _compactMobileThreadCacheMedia(m?.files),
    artifacts: _compactMobileThreadCacheMedia(m?.artifacts),
    fileChanges: _compactMobileThreadCacheFileChanges(m?.fileChanges),
    // The gateway can keep waiting for this answer after an iOS page eviction.
    // The question must survive in the local snapshot while the API reconnects.
    questionRequest: m?.questionRequest && typeof m.questionRequest === 'object'
      ? m.questionRequest : undefined,
    // Keep every supported rich card in the offline/reconnect snapshot. Voice
    // show_ui cards use concrete types such as weather, chart, and sources;
    // filtering to only legacy `visual` cards made them vanish after recovery.
    richArtifacts: Array.isArray(m?.richArtifacts)
      ? m.richArtifacts.filter((item) => item && typeof item === 'object').slice(-8).map((item) => ({ ...item }))
      : undefined,
    productCarousel: m?.productCarousel && typeof m.productCarousel === 'object' ? {
      title: String(m.productCarousel.title || '').slice(0, 160),
      source: String(m.productCarousel.source || '').slice(0, 240),
      items: (Array.isArray(m.productCarousel.items) ? m.productCarousel.items : []).slice(0, 12).map((item) => ({
        title: String(item?.title || '').slice(0, 240),
        price: String(item?.price || '').slice(0, 80),
        description: String(item?.description || '').slice(0, 500),
        imageUrl: /^data:/i.test(String(item?.imageUrl || '')) ? undefined : String(item?.imageUrl || '').slice(0, 1200),
        imagePath: String(item?.imagePath || '').slice(0, 500),
        productUrl: String(item?.productUrl || '').slice(0, 1200),
        merchant: String(item?.merchant || '').slice(0, 120),
      })),
    } : undefined,
  };
  if (!compact.processEntries.length) delete compact.processEntries;
  if (!compact.liveTraceEntries.length) delete compact.liveTraceEntries;
  for (const key of ['generatedImages', 'generatedVideos', 'files', 'artifacts']) {
    if (!compact[key]?.length) delete compact[key];
  }
  if (!_hasMobileFileChanges(compact.fileChanges)) {
    delete compact.fileChanges;
  }
  if (!compact.richArtifacts?.length) delete compact.richArtifacts;
  return compact;
}

function _trimMobileThreadCacheToBudget(thread) {
  const safe = (Array.isArray(thread) ? thread : [])
    .filter(_isMobileMessageCacheable)
    .slice(-PM_MOBILE_THREAD_CACHE_MAX)
    .map(_compactMobileThreadCacheMessage);
  // Tool traces are by far the largest part of a long, tool-heavy chat and the
  // gateway still has them. Shed them from the oldest replies first (never the
  // newest two) before dropping whole messages: dropping messages left the next
  // cold open with only the last few rows of the chat.
  const sizes = safe.map((message) => JSON.stringify(message).length + 1);
  let total = sizes.reduce((sum, size) => sum + size, 1);
  const newestReplies = new Set(safe.map((message, index) => (message?.role === 'ai' ? index : -1))
    .filter((index) => index >= 0).slice(-2));
  for (let i = 0; i < safe.length && total > PM_MOBILE_THREAD_CACHE_ENTRY_CHAR_BUDGET; i += 1) {
    const message = safe[i];
    if (newestReplies.has(i) || !(message?.liveTraceEntries || message?.processEntries)) continue;
    const { liveTraceEntries, processEntries, ...rest } = message;
    safe[i] = rest;
    const size = JSON.stringify(rest).length + 1;
    total -= sizes[i] - size;
    sizes[i] = size;
  }
  while (safe.length > 4 && total > PM_MOBILE_THREAD_CACHE_ENTRY_CHAR_BUDGET) {
    safe.shift();
    total -= sizes.shift();
  }
  return safe;
}

export function _saveMobileThreadCache(sessionId, thread) {
  const sid = mobileThreadCacheKey(String(sessionId || '').trim());
  if (!sid || sid === MOBILE_CHAT_SESSION_ID) return;
  try {
    let safe = _trimMobileThreadCacheToBudget(thread);
    const store = _readMobileThreadCacheStore();
    const latestTimestamp = safe.reduce((latest, message) => Math.max(latest, Number(message?.timestamp || 0) || 0), 0);
    store[sid] = {
      schemaVersion: 2,
      thread: safe,
      savedAt: Date.now(),
      latestTimestamp,
      messageCount: safe.length,
    };
    // Keep a small recent-session set and a hard total payload budget.
    const keys = Object.keys(store).filter((k) => k !== sid);
    if (keys.length >= PM_MOBILE_THREAD_CACHE_SESSION_MAX) {
      const sorted = keys.sort((a, b) => (store[a]?.savedAt || 0) - (store[b]?.savedAt || 0));
      sorted.slice(0, keys.length - (PM_MOBILE_THREAD_CACHE_SESSION_MAX - 1)).forEach((k) => delete store[k]);
    }
    while (Object.keys(store).length > 1 && JSON.stringify(store).length > PM_MOBILE_THREAD_CACHE_TOTAL_CHAR_BUDGET) {
      const oldest = Object.keys(store)
        .filter((key) => key !== sid)
        .sort((a, b) => (store[a]?.savedAt || 0) - (store[b]?.savedAt || 0))[0];
      if (!oldest) break;
      delete store[oldest];
    }
    // Quota may be lower on an iOS PWA. Evict old sessions, then shrink this
    // one and retry instead of silently leaving an ancient snapshot behind.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        localStorage.setItem(PM_MOBILE_THREAD_CACHE_KEY, JSON.stringify(store));
        if (attempt > 0) console.info('[mobile cache] recovered after quota eviction', { sessionId: sid, attempt });
        return;
      } catch (err) {
        const oldest = Object.keys(store)
          .filter((key) => key !== sid)
          .sort((a, b) => (store[a]?.savedAt || 0) - (store[b]?.savedAt || 0))[0];
        if (oldest) {
          delete store[oldest];
          continue;
        }
        if (safe.length <= 4) {
          console.warn('[mobile cache] snapshot could not be stored', { sessionId: sid, error: String(err?.message || err) });
          return;
        }
        safe = safe.slice(Math.max(0, Math.floor(safe.length / 3)));
        store[sid] = { ...store[sid], thread: safe, messageCount: safe.length };
      }
    }
  } catch (err) {
    console.warn('[mobile cache] snapshot serialization failed', { sessionId: sid, error: String(err?.message || err) });
  }
}

function _readMobileThreadCacheStore() {
  try {
    const raw = localStorage.getItem(PM_MOBILE_THREAD_CACHE_KEY)
      || localStorage.getItem(PM_MOBILE_THREAD_CACHE_LEGACY_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

export function _loadMobileThreadCache(sessionId) {
  const sid = mobileThreadCacheKey(String(sessionId || '').trim());
  if (!sid || sid === MOBILE_CHAT_SESSION_ID) return [];
  try {
    const store = _readMobileThreadCacheStore();
    const entry = store[sid];
    if (!entry || !Array.isArray(entry.thread)) return [];
    // Discard cache older than 24h — stale enough to be confusing
    if (Date.now() - Number(entry.savedAt || 0) > 86_400_000) return [];
    if (_mobileThreadLooksRoleGrouped(entry.thread)) {
      delete store[sid];
      try { localStorage.setItem(PM_MOBILE_THREAD_CACHE_KEY, JSON.stringify(store)); } catch {}
      return [];
    }
    // Older snapshots may contain the pre-fix summary rows. They are live UI
    // state, not transcript history; drop them before hydration so a cold
    // open cannot turn a replaced summary back into a regular thought.
    return entry.thread.map((message) => {
      if (!message || typeof message !== 'object') return message;
      const next = { ...message };
      next.processEntries = _mobileDurableReasoningEntries(next.processEntries);
      next.liveTraceEntries = _mobileDurableReasoningEntries(next.liveTraceEntries);
      // A page can be evicted between the terminal `final` frame and the
      // transport's later `done` cleanup. The final marker plus visible answer
      // is already a durable completion boundary; never hydrate that cached
      // row back into a live turn on the next foreground/reconnect.
      if (next.role === 'ai'
        && next.streaming === true
        && next._pmFinalReceived === true
        && _mobileAssistantHasVisibleAnswer(next)) {
        next.streaming = false;
        next._pmFinalized = true;
      }
      if (!next.processEntries.length) delete next.processEntries;
      if (!next.liveTraceEntries.length) delete next.liveTraceEntries;
      return next;
    });
  } catch { return []; }
}

const _mobileThreadCacheSaveTimers = new Map();

export function _scheduleMobileThreadCacheSave(sessionId, delayMs = 700) {
  const sid = String(sessionId || '').trim();
  if (!sid || sid === MOBILE_CHAT_SESSION_ID || !Array.isArray(__pmChat.threads?.[sid])) return;
  const prior = _mobileThreadCacheSaveTimers.get(sid);
  if (prior) clearTimeout(prior);
  const timer = setTimeout(() => {
    _mobileThreadCacheSaveTimers.delete(sid);
    _saveMobileThreadCache(sid, __pmChat.threads?.[sid] || []);
  }, Math.max(80, Number(delayMs) || 700));
  _mobileThreadCacheSaveTimers.set(sid, timer);
}

export function _flushMobileThreadCacheSave(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || sid === MOBILE_CHAT_SESSION_ID || !Array.isArray(__pmChat.threads?.[sid])) return;
  const prior = _mobileThreadCacheSaveTimers.get(sid);
  if (prior) clearTimeout(prior);
  _mobileThreadCacheSaveTimers.delete(sid);
  _saveMobileThreadCache(sid, __pmChat.threads[sid]);
}

if (typeof window !== 'undefined' && !window.__pmMobileThreadCacheLifecycleInstalled) {
  window.__pmMobileThreadCacheLifecycleInstalled = true;
  const flushActive = () => _flushMobileThreadCacheSave(__pmChat.activeSessionId);
  window.addEventListener('pagehide', flushActive);
  window.addEventListener('beforeunload', flushActive);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushActive();
    } else {
      _scheduleMobileSessionFreshnessRefresh(__pmChat.activeSessionId, { delayMs: 80 });
    }
  });
}
