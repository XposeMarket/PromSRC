// Shared mobile chat state, storage keys, runtime adapter, timeline and render scheduler.
import { MOBILE_CHAT_SESSION_ID, loadMobileChatHistoryPage } from '../mobile-api.js';
import { getActiveGatewayId, getMobileSessionTarget } from '../mobile-gateway-catalog.js';
import { createMobileChatRuntimeAdapter } from '../../features/chat/runtime/mobile-chat-adapter.js';
import { createMobileTimelineView } from '../../features/chat/timeline/mobile-timeline-view.js';
import { _isMobileHiddenTranscriptMessage } from './history/server-mapping.js';
import { _mergeMobileHistoryPageWithCurrent, _mergeMobileSessionThreadWithLocal } from './history/merge.js';
import { _pmNormalizeSelectedComposerSkillRefs, _pmNormalizeSelectedSkillIds } from './composer/skill-picker.js';

// Persistent in-tab thread. Survives navigation between mobile pages.
export const PM_MOBILE_ACTIVE_RUN_KEY = 'pm_mobile_active_chat_run';
export const PM_MOBILE_ACTIVE_RUNS_KEY = 'pm_mobile_active_chat_runs';
export const PM_MOBILE_LAST_CHAT_SESSION_KEY = 'pm_mobile_last_chat_session';
export const PM_MOBILE_THREAD_CACHE_KEY = 'pm_mobile_thread_cache_v2';
export const PM_MOBILE_THREAD_CACHE_LEGACY_KEY = 'pm_mobile_thread_cache_v1';
export const PM_MOBILE_THREAD_CACHE_MAX = 80;
export const PM_MOBILE_THREAD_CACHE_SESSION_MAX = 6;
export const PM_MOBILE_THREAD_CACHE_ENTRY_CHAR_BUDGET = 280_000;
export const PM_MOBILE_THREAD_CACHE_TOTAL_CHAR_BUDGET = 1_500_000;
export const PM_MOBILE_CHAT_MESSAGE_PAGE_SIZE = 20;
export const PM_MOBILE_SIDE_CHAT_LINKS_KEY = 'prometheus_side_chat_links_v1';
const PM_MOBILE_GOAL_CACHE_KEY = 'pm_mobile_main_chat_goals_v1';
const PM_MOBILE_LAST_GOAL_SESSION_KEY = 'pm_mobile_last_goal_session';

function _readMobileGoalCache() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PM_MOBILE_GOAL_CACHE_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function _writeMobileGoalCache(goals = __pmChat.mainChatGoals) {
  try {
    const safe = {};
    Object.entries(goals || {}).forEach(([sid, goal]) => {
      const key = String(sid || '').trim();
      if (key && goal && goal.status !== 'cleared') safe[key] = goal;
    });
    localStorage.setItem(PM_MOBILE_GOAL_CACHE_KEY, JSON.stringify(safe));
  } catch {}
}

export function _readMobileLastGoalSession() {
  try {
    return String(localStorage.getItem(PM_MOBILE_LAST_GOAL_SESSION_KEY) || '').trim();
  } catch {
    return '';
  }
}

export function _rememberMobileLastGoalSession(sessionId, goal) {
  const sid = String(sessionId || '').trim();
  try {
    if (sid && goal && goal.status !== 'cleared') {
      localStorage.setItem(PM_MOBILE_LAST_GOAL_SESSION_KEY, sid);
      return;
    }
    if (sid && _readMobileLastGoalSession() === sid) {
      localStorage.removeItem(PM_MOBILE_LAST_GOAL_SESSION_KEY);
    }
  } catch {}
}

export const __pmChat = (window.__pmChat = window.__pmChat || {
  activeSessionId: MOBILE_CHAT_SESSION_ID,
  threads: { [MOBILE_CHAT_SESSION_ID]: [] },
  attachments: {},
  thread: [],  // legacy alias for the active thread
  busy: false,
  abort: null,
  activeRuns: {},
  drawerRunSessionIds: new Set(),
  statusTimer: null,
  recoverTimer: null,
  backgroundSpawnLanes: {},
  toolProgressBySession: {},
  pendingApprovals: {},
  sentClientRequestIds: {},
  queuedPrompts: {},
  mainChatGoals: _readMobileGoalCache(),
  goalDetailsOpen: {},
  goalTimer: null,
  editingMessageIndex: -1,
  historyPagination: {},
  resolvedQuestionIds: {},
  mobileRecoveryOwners: {},
  mobileRecoveryUncertainSince: {},
});

if (!__pmChat.mainChatGoals || typeof __pmChat.mainChatGoals !== 'object') __pmChat.mainChatGoals = {};
if (!__pmChat.historyPagination || typeof __pmChat.historyPagination !== 'object') __pmChat.historyPagination = {};
__pmChat.mainChatGoals = { ..._readMobileGoalCache(), ...__pmChat.mainChatGoals };
if (!__pmChat.goalDetailsOpen || typeof __pmChat.goalDetailsOpen !== 'object') __pmChat.goalDetailsOpen = {};
if (!__pmChat.toolProgressBySession || typeof __pmChat.toolProgressBySession !== 'object') __pmChat.toolProgressBySession = {};
if (!__pmChat.resolvedQuestionIds || typeof __pmChat.resolvedQuestionIds !== 'object') __pmChat.resolvedQuestionIds = {};
if (!__pmChat.mobileRecoveryOwners || typeof __pmChat.mobileRecoveryOwners !== 'object') __pmChat.mobileRecoveryOwners = {};
if (!__pmChat.mobileRecoveryUncertainSince || typeof __pmChat.mobileRecoveryUncertainSince !== 'object') __pmChat.mobileRecoveryUncertainSince = {};

export let receipts = null;
export const mobileChatSteerSnapshotWriteQueues = new Map();

// The runtime already keys by (gateway, session). Its legacy UI dictionaries
// use a raw id, so park their entries when two computers have the same local id.
const threadOwners = new Map();
const parkedThreads = new Map();
export function selectMobileThreadOwner(sid, gatewayId) {
  const bound = getMobileSessionTarget(sid);
  const previous = threadOwners.get(sid) || bound?.gatewayId;
  threadOwners.set(sid, gatewayId);
  if (!previous || previous === gatewayId || previous === bound?.previousGatewayId && gatewayId === bound.gatewayId) return;
  const old = {};
  const key = `${gatewayId}::${sid}`;
  const next = parkedThreads.get(key) || {};
  for (const field of ['threads', 'historyPagination', 'attachments', 'activeRuns', 'queuedPrompts', 'toolProgressBySession', 'mainChatGoals', 'goalDetailsOpen', 'backgroundSpawnLanes']) {
    const records = __pmChat[field];
    if (!records) continue;
    if (Object.hasOwn(records, sid)) old[field] = records[sid];
    if (Object.hasOwn(next, field)) records[sid] = next[field];
    else delete records[sid];
  }
  parkedThreads.set(`${previous}::${sid}`, old);
  parkedThreads.delete(key);
  __pmChat.drawerRunSessionIds.delete(sid);
}

export function mobileThreadCacheKey(sid) {
  const gatewayId = threadOwners.get(sid);
  return gatewayId && gatewayId !== getMobileSessionTarget(sid)?.gatewayId ? `${gatewayId}::${sid}` : sid;
}

export const mobileChatRuntimeAdapter = createMobileChatRuntimeAdapter({
  defaultSessionId: MOBILE_CHAT_SESSION_ID,
  getState: () => __pmChat,
  getSessionTarget: sid => threadOwners.has(sid) ? { gatewayId: threadOwners.get(sid) } : getMobileSessionTarget(sid),
  getActiveGatewayId,
  loadHistoryPage: loadMobileChatHistoryPage,
  mergeHistory: _mergeMobileSessionThreadWithLocal,
  mergeOlderHistory: _mergeMobileHistoryPageWithCurrent,
  normalizeSkillIds: _pmNormalizeSelectedSkillIds,
  normalizeSkillRefs: _pmNormalizeSelectedComposerSkillRefs,
});
export const _makeMobileQueuedPrompt=mobileChatRuntimeAdapter.createQueuedPrompt;
export const _markMobileSessionRunning = mobileChatRuntimeAdapter.setRunning;
export const {
  controller: mobileTimelineController,
  scheduler: mobileStreamRenderScheduler,
  entries: _mobileTimelineEntries,
  rowSignature: chatTimelineRowSignature,
} = createMobileTimelineView({
  runtimeFor: mobileChatRuntimeAdapter.runtimeFor,
  getRows: mobileChatRuntimeAdapter.getTranscriptRows,
  isHiddenMessage: _isMobileHiddenTranscriptMessage,
});

export function _activeMobileThread() {
  const sid = __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID;
  if (!__pmChat.threads[sid]) __pmChat.threads[sid] = [];
  __pmChat.thread = __pmChat.threads[sid];
  return __pmChat.thread;
}

export const _getMobileQueuedPrompts = mobileChatRuntimeAdapter.queue;

export function _newMobileClientRequestId(sessionId = '') {
  const sid = String(sessionId || 'mobile').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'mobile';
  const rand = Math.random().toString(36).slice(2, 10);
  return `${sid}_${Date.now().toString(36)}_${rand}`;
}

export function _nowTime() {
  const d = new Date();
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${String(m).padStart(2, '0')} ${ampm}`;
}

// Imports are read-only bindings, so other modules change this state through its owner.
export function assignReceipts(value) { return (receipts = value); }
