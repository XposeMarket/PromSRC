import { managedPrompt } from './thread-handoff';
import { readDurableDetachedTurns, removeDurableDetachedTurn, saveDurableDetachedTurn, type DurableDetachedTurn } from './detached-turn-continuity';
import crypto from 'crypto';
import {
  flushSession,
  getChatModelRoute,
  getHistory,
  getSession,
  getSessionDisplayTitle,
  getWorkspace,
  listSessionSummaries,
  renameSession,
  sessionExists,
  setChatModelRoute,
  setSessionPinned,
  setWorkspace,
  touchSession,
} from '../session';
import { searchSessionSummariesInWorker } from './session-search-worker-client.js';
import {
  attachSessionToProject,
  createProject,
  detachSessionFromProject,
  findProjectBySessionId,
  getProject,
  listProjects,
  listSidebarProjects,
  reorderProjectSidebar,
  resolveAllowedProjectDirectory,
  type Project,
} from '../projects/project-store';
import { chatPlace, chatsLivingOn, checkedPlace, mayHandOver, placeOf, projectIn, putInProject } from '../computers/place';
import { getComputerHome } from '../computers/runtime';
import { computerName } from '../computers/tool-def';
import { setSessionComputer } from '../session';
import type { ProjectPlace } from '../projects/project-store';
import { unsettleSessionSafely } from '../session-settlement';
import { wakeThreadOrigin } from '../session-wake';
import { resolveChatModelRouteSource, resolveConfiguredMainChatRouteSource, validateChatModelRoute } from '../chat/chat-model-route';
import type { ResolvedTurnRouteSource } from '../chat/turn-route-snapshot';
import { handleMainChatGoalCommand } from '../main-chat-goals';
import { abortLiveRuntime, addPendingRuntimeSteerForSession, clearStartingSessionSteers, finishLiveRuntime, listInterruptedRuntimes, listLiveRuntimes, registerLiveRuntime, onRuntimeSteersDelivered, updateLiveRuntimeCheckpoint, type RuntimeSteerEvent } from '../live-runtime-registry';
import type { ChatSteerInternalOptions } from '../routes/chat/steer';
import { peerMessageLabel, peerSteerSender } from './peer-message-label';
import {
  cancelThreadSupervision,
  assertThreadSupervisionFollowUpAllowed,
  commitThreadSupervisionFollowUp,
  createThreadSupervision,
  getThreadSupervision,
  isThreadSupervisionFollowUpDuplicate,
  listThreadSupervisions,
  leaseThreadSupervisionReview,
  notifyThreadSupervision,
  pauseThreadSupervision,
  resumeThreadSupervision,
  reviseThreadSupervision,
  resolveThreadSupervisionReview,
  updateThreadSupervision,
  waitForThreadSupervisionUpdate,
  type ThreadSupervision,
} from './thread-supervision';

export interface PrometheusThreadOpsDeps {
  runInteractiveTurn?: (...args: any[]) => Promise<any>;
  broadcastWS?: (data: any) => void;
  /** The real owner session for a hidden persistent supervisor runtime. */
  ownerSessionIdOverride?: string;
  /** The one supervision record owned by that hidden runtime. */
  supervisionIdOverride?: string;
  abortSignal?: { aborted: boolean; signal?: AbortSignal };
}

/**
 * Visible live-steer delivery, wired by chat.router. It saves the message in the
 * target chat and broadcasts it, so a peer steer reads like any other message
 * instead of reaching only the model.
 */
type ThreadSteerDelivery = (body: Record<string, any>, internal: ChatSteerInternalOptions) => { status: number; body: any };
let deliverThreadSteer: ThreadSteerDelivery | null = null;
let stopShowingHeldSteers: (() => void) | null = null;
export function setThreadSteerDelivery(deliver: ThreadSteerDelivery | null): void {
  deliverThreadSteer = deliver;
  stopShowingHeldSteers?.();
  stopShowingHeldSteers = deliver ? onRuntimeSteersDelivered((events) => events.forEach(showHeldPeerSteer)) : null;
}

function peerSteerDisplay(actorSessionId: string): ChatSteerInternalOptions {
  return {
    channel: 'system',
    channelLabel: 'peer_thread',
    workflowLabel: peerMessageLabel(actorSessionId),
    // Another chat's message is not the user's answer to a question or approval.
    notifyWaiters: false,
  };
}

/** A steer held for a run that was still starting has no row yet. Show it once the model has it. */
function showHeldPeerSteer(event: RuntimeSteerEvent): void {
  const sender = peerSteerSender(event);
  if (!sender || getSession(event.sessionId).history.some((row) => row.messageId === `chat-steer:${event.id}`)) return;
  deliverThreadSteer?.({ sessionId: event.sessionId, message: event.message, source: event.source }, { ...peerSteerDisplay(sender), acceptedEvent: event });
}

function steerTargetThread(
  actorSessionId: string,
  targetSessionId: string,
  message: string,
  options: { kind: RuntimeSteerEvent['kind']; requiresResponse: boolean },
): any {
  const source = `peer_session:${actorSessionId}`;
  const response = {
    kind: options.kind,
    requiresWorkerResponse: options.requiresResponse,
    responseMode: options.requiresResponse ? 'worker_reply' as const : 'silent' as const,
  };
  if (deliverThreadSteer && activeRuntimeForSession(targetSessionId)) {
    const { status, body } = deliverThreadSteer({ sessionId: targetSessionId, message, source }, {
      ...response,
      ...peerSteerDisplay(actorSessionId),
    });
    if (status !== 200) return { ok: false, error: body?.error };
    return { ok: true, sessionId: targetSessionId, eventId: body.eventId, runtimeId: body.runtimeId, messageId: body.messageId };
  }
  const result = addPendingRuntimeSteerForSession(targetSessionId, {
    ...response,
    message,
    source,
    // Handed to the runtime but not registered yet: hold for registration.
    queueIfStarting: isSessionRunStarting(targetSessionId),
  } as any);
  return !result.ok || result.runtime ? result : { ...result, queued: true, appliedTo: 'next_runtime_start' };
}

export type ManagedThreadLaunchMode = 'ping' | 'forget' | 'supervise';
export type ThreadSessionState = 'active' | 'settled' | 'all';

const MANAGED_THREAD_LAUNCH_ROUTES: Record<ManagedThreadLaunchMode, string> = {
  ping: 'create_and_ping',
  forget: 'create_and_forget',
  supervise: 'create_and_supervise',
};

/**
 * Normalize the three explicit creation routes while retaining the old
 * follow=true/follow=false contract for callers that have not migrated yet.
 * Explicit launch_mode always wins over the legacy follow flag.
 */
export function normalizeManagedThreadLaunchMode(input: any, defaults: any = {}): ManagedThreadLaunchMode {
  const requested = requestedRouteString(input, defaults, ['launch_mode', 'launchMode', 'mode']);
  if (requested.present && requested.value) {
    const value = requested.value.toLowerCase().replace(/[\s-]+/g, '_');
    const aliases: Record<string, ManagedThreadLaunchMode> = {
      ping: 'ping',
      notify: 'ping',
      notify_on_complete: 'ping',
      ping_when_complete: 'ping',
      create_and_ping: 'ping',
      forget: 'forget',
      none: 'forget',
      fire_and_forget: 'forget',
      create_and_forget: 'forget',
      supervise: 'supervise',
      supervised: 'supervise',
      follow: 'supervise',
      goal: 'supervise',
      create_and_supervise: 'supervise',
    };
    const normalized = aliases[value];
    if (normalized) return normalized;
    throw new Error('launch_mode must be one of ping, forget, or supervise.');
  }
  const legacyFollow = requestedRouteValue(input, defaults, ['follow']);
  return legacyFollow.present && legacyFollow.value === false ? 'ping' : 'supervise';
}

type ManagedThreadRoute = {
  providerId: string;
  model: string;
  reasoningEffort?: string;
  accountId?: string;
};

function requestedRouteValue(input: any, defaults: any, keys: string[]): { present: boolean; value: any } {
  for (const source of [input, defaults]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(source, key)) return { present: true, value: source[key] };
    }
  }
  return { present: false, value: undefined };
}

function requestedRouteString(input: any, defaults: any, keys: string[]): { present: boolean; value?: string } {
  const requested = requestedRouteValue(input, defaults, keys);
  const value = String(requested.value ?? '').trim();
  return { present: requested.present, ...(value ? { value } : {}) };
}

/**
 * Turn a thread-creation request into a sticky chat route. No route fields
 * means no override: the chat continues to inherit Main Chat on every turn.
 */
export function resolveManagedThreadModelRoute(
  input: any,
  defaults: any,
  inherited: ResolvedTurnRouteSource = resolveConfiguredMainChatRouteSource(),
): ManagedThreadRoute | undefined {
  const provider = requestedRouteString(input, defaults, ['provider_id', 'providerId', 'provider']);
  const model = requestedRouteString(input, defaults, ['model']);
  const reasoning = requestedRouteString(input, defaults, ['reasoning_effort', 'reasoningEffort']);
  const account = requestedRouteString(input, defaults, ['account_id', 'accountId']);
  if (!provider.present && !model.present && !reasoning.present && !account.present) return undefined;

  const providerId = provider.value || String(inherited.providerId || '').trim();
  const providerConfig = inherited.config?.llm?.providers?.[providerId] || {};
  const modelName = model.value || (provider.present ? String(providerConfig.model || '').trim() : String(inherited.model || '').trim());
  if (!providerId || !modelName) {
    throw new Error('An explicit thread model route requires a provider and model. Supply provider_id and model, or configure a saved model for that provider.');
  }

  // Never carry Main Chat's account into a route for another provider.
  const sourceProvider = String(inherited.providerId || '').trim();
  const sourceAccount = sourceProvider === providerId ? String(inherited.accountId || '').trim() : '';
  return {
    providerId,
    model: modelName,
    // Unspecified reasoning follows Main Chat's effort even when switching
    // provider. The per-provider saved value is often a stale "low" left by
    // helper/tier routing, which silently degraded managed threads.
    ...(reasoning.present
      ? (reasoning.value ? { reasoningEffort: reasoning.value } : {})
      : (inherited.reasoningEffort
        ? { reasoningEffort: String(inherited.reasoningEffort).trim() }
        : (provider.present && providerConfig.reasoning_effort
          ? { reasoningEffort: String(providerConfig.reasoning_effort).trim() }
          : {}))),
    ...((account.present ? account.value : sourceAccount)
      ? { accountId: account.present ? account.value! : sourceAccount }
      : {}),
  };
}

function activeRuntimeForSession(sessionId: string): any | null {
  return listLiveRuntimes()
    .filter((runtime) => String(runtime.sessionId || '') === sessionId)
    .sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0))[0] || null;
}

/**
 * Thread operations are an operator/model-facing inventory, so settled chats
 * remain discoverable by default. Callers can still narrow this to active or
 * settled sessions explicitly.
 */
export function normalizeThreadSessionState(args: any): ThreadSessionState {
  const hasState = args && typeof args === 'object'
    && (Object.prototype.hasOwnProperty.call(args, 'state')
      || Object.prototype.hasOwnProperty.call(args, 'session_state')
      || Object.prototype.hasOwnProperty.call(args, 'sessionState'));
  const raw = hasState
    ? (args.state ?? args.session_state ?? args.sessionState)
    : args?.include_settled === false
      ? 'active'
      : 'all';
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'active' || value === 'open') return 'active';
  if (value === 'settled' || value === 'settle') return 'settled';
  if (value === 'all' || value === 'any' || value === 'both' || value === '') return 'all';
  throw new Error('state must be one of active, settled, or all.');
}

function sessionRouteState(sessionId: string): Record<string, any> {
  try { return resolveChatModelRouteSource(sessionId).state; }
  catch { return { mode: getChatModelRoute(sessionId) ? 'explicit' : 'inherited', availability: 'unavailable' }; }
}

function sessionSummaryWithRuntime(session: any): Record<string, any> {
  return { ...session, runtime: activeRuntimeForSession(session.id), chatModelRoute: sessionRouteState(session.id) };
}

/** The project of a chat, and the folder it works in when that is on another computer. */
function livesIn(sessionId: string): Record<string, any> {
  const project = findProjectBySessionId(sessionId);
  const place = placeOf(sessionId);
  return { ...(project ? { project: project.name } : {}), ...(place ? { computer: computerName(place.computer), folder: place.folder } : {}) };
}

// list/find are inventory calls. Full summaries embedded each session's live
// progress log and route internals (~5KB per chat), flooding model context.
// Return the fields a caller needs to pick a thread; use status/read for depth.
function compactSessionSummary(session: any): Record<string, any> {
  const runtime = activeRuntimeForSession(session.id);
  const route = sessionRouteState(session.id) as any;
  const effective = route?.effective || {};
  return {
    id: session.id,
    title: session.title,
    channel: session.channel,
    preview: String(session.preview || '').replace(/\s+/g, ' ').slice(0, 160),
    messageCount: session.messageCount,
    lastActiveAt: session.lastActiveAt,
    pinned: !!session.pinnedAt,
    settled: !!session.settled,
    activeRun: !!(session.activeRun || runtime),
    ...(runtime ? { runtime: { id: runtime.id, kind: runtime.kind, status: runtime.status, startedAt: runtime.startedAt } } : {}),
    ...(getPendingDetachedRun(session.id) ? { queuedRun: true } : {}),
    ...livesIn(session.id),
    ...(effective.providerId ? { model: `${effective.providerId}/${effective.model || ''}`, reasoning: effective.reasoningEffort } : {}),
  };
}

/**
 * Default read shape: what was said, when, and what files/media it produced.
 * Per-message process/trace telemetry made a 200-message read ~770 KB
 * (Dec 9 2026); verbose:true restores it for debugging a run.
 * fileChanges keeps the counts and each file's path/status (no diff previews).
 */
export function compactThreadHistoryMessage(message: any): Record<string, any> {
  const out: Record<string, any> = {
    role: message?.role,
    timestamp: message?.timestamp,
    content: message?.content,
  };
  if (message?.messageKind) out.messageKind = message.messageKind;
  const fileChanges = compactFileChanges(message?.fileChanges);
  if (fileChanges) out.fileChanges = fileChanges;
  for (const key of ['canvasFiles', 'artifacts', 'generatedImages', 'generatedVideos'] as const) {
    const value = message?.[key];
    if (Array.isArray(value) ? value.length > 0 : value) out[key] = value;
  }
  return out;
}

/** Per-message cap on listed files; a large refactor turn can touch hundreds. */
export const COMPACT_FILE_CHANGES_LIMIT = 20;

function compactFileChanges(value: any): Record<string, any> | undefined {
  const files = Array.isArray(value?.files) ? value.files : Array.isArray(value) ? value : [];
  if (!files.length) return undefined;
  const listed = files.slice(0, COMPACT_FILE_CHANGES_LIMIT);
  return {
    ...(value?.summary ? { summary: value.summary } : {}),
    files: listed.map((file: any) => {
      const entry: Record<string, any> = { path: file?.displayPath || file?.path, status: file?.status };
      if (file?.oldPath) entry.oldPath = file.oldPath;
      return entry;
    }),
    ...(files.length > listed.length ? { omittedFiles: files.length - listed.length } : {}),
  };
}

/** Default read/status shape of a live run. Its checkpoint journal holds every tool call and result of the turn. */
function compactRuntime(runtime: any): Record<string, any> | null {
  if (!runtime) return null;
  const { recoveryData: _recoveryData, checkpoint, detail, ...rest } = runtime;
  const text = (value: unknown) => typeof value === 'string' && value ? value.slice(0, 240) : undefined;
  return {
    ...rest,
    detail: text(detail),
    ...(checkpoint ? {
      checkpoint: {
        event: checkpoint.event,
        phase: checkpoint.phase,
        toolName: checkpoint.toolName,
        message: text(checkpoint.message),
        pendingSteerCount: checkpoint.pendingSteerCount,
        updatedAt: checkpoint.updatedAt,
      },
    } : {}),
  };
}

function sessionSnapshot(sessionId: string, includeHistory = false, historyLimit = 40, verbose = false): Record<string, any> {
  const session = getSession(sessionId);
  const runtime = activeRuntimeForSession(sessionId);
  const recent = includeHistory
    ? getHistory(sessionId).slice(-Math.max(1, Math.min(200, historyLimit)))
    : undefined;
  const history = recent && !verbose
    ? recent.map(compactThreadHistoryMessage)
    : recent
    ? recent.map((message: any) => ({
        role: message.role,
        content: message.content,
        timestamp: message.timestamp,
        messageKind: message.messageKind,
        fileChanges: message.fileChanges,
        canvasFiles: message.canvasFiles,
        artifacts: message.artifacts,
        generatedImages: message.generatedImages,
        generatedVideos: message.generatedVideos,
        processEntries: message.processEntries,
        toolLog: message.toolLog,
        reasoningSummary: message.reasoningSummary,
        thinking: message.thinking,
        turnProviderUsage: message.turnProviderUsage,
        toolResultBudget: message.toolResultBudget,
        liveTraceEntries: message.liveTraceEntries,
      }))
    : undefined;
  return {
    id: session.id,
    title: getSessionDisplayTitle(session),
    channel: session.channel,
    ...(placeOf(sessionId) ? {} : { workspace: session.workspace }),
    ...livesIn(sessionId),
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt,
    pinnedAt: session.pinnedAt || null,
    settledAt: session.settledAt || null,
    settled: !!session.settledAt,
    chatModelRoute: sessionRouteState(sessionId),
    messageCount: session.history.length,
    runtime: verbose ? runtime : compactRuntime(runtime),
    mainChatGoal: session.mainChatGoal || null,
    ...(history ? { history } : {}),
  };
}


function followUpFingerprint(targetSessionId: string, message: string): string {
  return crypto.createHash('sha256')
    .update(`${String(targetSessionId || '').trim()}\n${String(message || '').replace(/\s+/g, ' ').trim()}`)
    .digest('hex');
}

// A detached run is "queued" from the moment thread ops accepts it until the
// chat runtime registers a steerable live runtime. Steer/interrupt used to be
// rejected (steer) or silently no-op (interrupt) in that window, which is the
// moment a supervisor most often wants to redirect. Track the window here.
type PendingDetachedRun = {
  targetSessionId: string;
  prompt: string;
  queuedAt: number;
  steers: string[];
  cancelled: boolean;
  cancelReason?: string;
};
const pendingDetachedRuns = new Map<string, PendingDetachedRun>();

// Sessions whose detached run was handed to runInteractiveTurn and has not
// settled yet. Covers the gap before the chat runtime registers.
const startingDetachedSessions = new Map<string, number>();
const STARTING_WINDOW_MS = 2 * 60_000;
function isSessionRunStarting(sessionId: string): boolean {
  const at = startingDetachedSessions.get(sessionId);
  return !!at && Date.now() - at < STARTING_WINDOW_MS;
}

export function getPendingDetachedRun(targetSessionId: string): PendingDetachedRun | undefined {
  const id = String(targetSessionId || '').trim();
  const live = pendingDetachedRuns.get(id);
  if (live) return live;
  const saved = readDurableDetachedTurns().find((item) => item.targetSessionId === id);
  return saved ? { targetSessionId: id, prompt: saved.prompt, queuedAt: saved.queuedAt,
    steers: saved.steers, cancelled: false } : undefined;
}

function composeQueuedPrompt(pending: PendingDetachedRun): string {
  if (!pending.steers.length) return pending.prompt;
  return [
    pending.prompt,
    '',
    '[STEER RECEIVED BEFORE THIS RUN STARTED]',
    ...pending.steers.map((steer, index) => `${index + 1}. ${steer}`),
    'Apply these instructions; they take priority over conflicting parts of the original request.',
  ].join('\n');
}

export function resumeDurableDetachedTurns(deps: PrometheusThreadOpsDeps): number {
  if (!deps.runInteractiveTurn) return 0;
  let count = 0;
  for (const turn of readDurableDetachedTurns()) {
    // A registered owner is recovered from its runtime checkpoint. Replaying
    // the accepted prompt as a new turn would duplicate tool side effects.
    if (listInterruptedRuntimes().some((runtime) => runtime.kind === 'main_chat'
      && runtime.sessionId === turn.targetSessionId && !runtime.recoveryData?.recoveredAt)) {
      removeDurableDetachedTurn(turn.targetSessionId, turn.queuedAt);
      continue;
    }
    if (listLiveRuntimes().some((runtime) => runtime.kind === 'main_chat' && runtime.sessionId === turn.targetSessionId)) {
      removeDurableDetachedTurn(turn.targetSessionId, turn.queuedAt);
      continue;
    }
    const history = getHistory(turn.targetSessionId, 40);
    if (history.some((message: any) => message.role === 'assistant'
      && Number(message.timestamp || 0) >= turn.queuedAt
      && message.messageKind !== 'restart_status' && message.messageKind !== 'runtime_status')) {
      removeDurableDetachedTurn(turn.targetSessionId, turn.queuedAt);
      continue;
    }
    runDetached(deps, turn.ownerSessionId, turn.targetSessionId, turn.prompt, {
      supervisionId: turn.supervisionId,
      notifyOrigin: turn.notifyOrigin,
      notifyOnComplete: turn.notifyOnComplete,
      notifyOnFailure: turn.notifyOnFailure,
      recovered: turn,
    });
    count++;
  }
  return count;
}

function runDetached(
  deps: PrometheusThreadOpsDeps,
  ownerSessionId: string,
  targetSessionId: string,
  prompt: string,
  options: {
    supervisionId?: string;
    notifyOrigin?: boolean;
    notifyOnComplete?: boolean;
    notifyOnFailure?: boolean;
    recovered?: DurableDetachedTurn;
  } = {},
): void {
  if (!deps.runInteractiveTurn) throw new Error('Interactive turn runtime is unavailable.');
  const supervisionId = String(options.supervisionId || '').trim() || undefined;
  const notifyOrigin = !supervisionId && options.notifyOrigin === true;
  const notifyOnComplete = options.notifyOnComplete === true;
  const notifyOnFailure = options.notifyOnFailure === true;
  const origin = {
    channel: 'system',
    surface: 'automation',
    device: 'server',
    source: 'peer_session',
    chatId: ownerSessionId,
    label: 'Prometheus managed thread',
  };
  const pending: PendingDetachedRun = {
    targetSessionId,
    prompt,
    queuedAt: options.recovered?.queuedAt || Date.now(),
    steers: options.recovered?.steers || [],
    cancelled: false,
  };
  // Accepted turns must survive a restart even before runtime admission.
  // Do not report the launch as queued if its receipt cannot be written.
  saveDurableDetachedTurn({ ownerSessionId, targetSessionId, prompt, queuedAt: pending.queuedAt,
    steers: pending.steers, supervisionId, notifyOrigin, notifyOnComplete, notifyOnFailure });
  pendingDetachedRuns.set(targetSessionId, pending);
  // Defer one tick so a steer/interrupt issued in the same tool round (or just
  // after create/send) lands before the turn is handed to the runtime.
  const start = async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (pendingDetachedRuns.get(targetSessionId) === pending) pendingDetachedRuns.delete(targetSessionId);
    if (pending.cancelled) {
      removeDurableDetachedTurn(targetSessionId, pending.queuedAt);
      return { text: '', cancelledBeforeStart: true, reason: pending.cancelReason };
    }
    startingDetachedSessions.set(targetSessionId, Date.now());
    const queuedPrompt = composeQueuedPrompt(pending);
    const peerContext = `[PEER SESSION CONTEXT]\nThis turn was started by Prometheus session ${ownerSessionId}. Work only on the target thread's stated objective. Report durable progress in this target thread.`;
    const controller = new AbortController();
    const abortSignal = { aborted: false, signal: controller.signal };
    const runtimeId = registerLiveRuntime({
      kind: 'main_chat', label: 'Managed thread turn', sessionId: targetSessionId, source: 'system',
      detail: queuedPrompt.slice(0, 160), recoveryPolicy: 'mark_interrupted', deferTerminalCleanup: true,
      abortSignal, onAbort: () => { abortSignal.aborted = true; controller.abort(); },
      recoveryData: { message: `${queuedPrompt}\n\n${peerContext}`, origin, rootStartedAt: pending.queuedAt },
    });
    removeDurableDetachedTurn(targetSessionId, pending.queuedAt);
    try {
      const result = await deps.runInteractiveTurn!(
        queuedPrompt,
        targetSessionId,
        (event: string, data: any) => updateLiveRuntimeCheckpoint(runtimeId, {
          event, at: Date.now(),
          ...(data?.message ? { message: String(data.message).slice(0, 1000) } : {}),
          ...(data?.action || data?.name ? { toolName: String(data.action || data.name) } : {}),
        }),
        undefined,
        abortSignal,
        peerContext,
        undefined,
        undefined,
        undefined,
        undefined,
        { runtimeId },
        origin,
      );
      return result;
    } finally {
      if (abortSignal.aborted || controller.signal.aborted) pending.cancelled = true;
      finishLiveRuntime(runtimeId);
    }
  };
  const settle = () => { startingDetachedSessions.delete(targetSessionId); };
  let paused = false;
  void start().finally(settle).then((result: any) => {
    if (result?.cancelledBeforeStart) {
      deps.broadcastWS?.({
        type: 'managed_thread_update',
        ownerSessionId,
        targetSessionId,
        supervisionId,
        status: 'cancelled_before_start',
        reason: result.reason,
      });
      return;
    }
    removeDurableDetachedTurn(targetSessionId, pending.queuedAt);
    const summary = String(result?.text || '').slice(0, 2000);
    const targetTitle = getSessionDisplayTitle(getSession(targetSessionId)) || 'The thread';
    const failed = !result || result.terminalFailure || result.usageLimitPaused || result.noResultFailure
      || result.emptyResponseExhausted || /^\s*error:/i.test(summary);
    if (pending.cancelled) {
      deps.broadcastWS?.({ type: 'managed_thread_update', ownerSessionId, targetSessionId, supervisionId, status: 'cancelled' });
      return;
    }
    if (failed && !supervisionId) {
      paused = !!result?.usageLimitPaused;
      throw new Error(paused ? 'Thread paused at usage limit.' : 'Thread failed to complete.');
    }
    if (notifyOrigin) wakeThreadOrigin(ownerSessionId, targetSessionId, pending.queuedAt, targetTitle, summary);
    if (notifyOnComplete) {
      deps.broadcastWS?.({
        type: 'managed_thread_turn_complete',
        ownerSessionId,
        targetSessionId,
        supervisionId,
        summary,
      });
      // Ping mode reports the detached target result immediately. Supervise
      // mode deliberately waits for the authoritative verification decision.
      deps.broadcastWS?.({
        type: 'voice_worker_update',
        id: `managed_thread_${targetSessionId}_complete_${Date.now()}`,
        sessionId: ownerSessionId,
        taskId: targetSessionId,
        title: targetTitle,
        kind: 'complete',
        critical: true,
        status: 'complete',
        text: summary
          ? `${targetTitle} completed. ${summary}`
          : `${targetTitle} completed.`,
        finalResult: summary,
        timestamp: Date.now(),
      });
    }
  }).catch((err: any) => {
    const error = String(err?.message || err);
    if (notifyOrigin && !pending.cancelled && err?.name !== 'AbortError') {
      const title = getSessionDisplayTitle(getSession(targetSessionId)) || 'The thread';
      wakeThreadOrigin(ownerSessionId, targetSessionId, pending.queuedAt, title, '', paused ? 'paused' : 'failed');
    }
    if (supervisionId) {
      const failed = updateThreadSupervision(supervisionId, {
        status: 'failed',
        pendingReview: false,
        reviewInFlight: false,
        finalVerificationState: 'failed',
        finalVerificationReason: `Failed to start target thread: ${String(err?.message || err)}`,
        finalSummary: `Failed to start target thread: ${String(err?.message || err)}`,
      });
      if (failed) notifyThreadSupervision(failed, deps.broadcastWS);
    }
    if (notifyOnFailure) {
      deps.broadcastWS?.({
        type: 'managed_thread_update',
        ownerSessionId,
        targetSessionId,
        supervisionId,
        error,
      });
      deps.broadcastWS?.({
        type: 'voice_worker_update',
        id: `managed_thread_${targetSessionId}_failed_${Date.now()}`,
        sessionId: ownerSessionId,
        taskId: targetSessionId,
        title: getSessionDisplayTitle(getSession(targetSessionId)) || 'The thread',
        kind: 'paused',
        critical: true,
        status: 'failed',
        text: `A thread you started could not complete: ${error}`,
        timestamp: Date.now(),
      });
    }
  });
}

function createManagedThread(
  ownerSessionId: string,
  input: any,
  defaults: any,
  deps: PrometheusThreadOpsDeps,
  { project, place }: Belongs = {},
): Record<string, any> {
  const title = String(input?.title || defaults?.title || 'New Prometheus thread').replace(/\s+/g, ' ').trim().slice(0, 80);
  const prompt = String(input?.prompt || input?.instruction || defaults?.prompt || '').trim();
  const objective = String(input?.objective || defaults?.objective || prompt).trim();
  const acceptanceCriteria = String(input?.acceptance_criteria || input?.acceptanceCriteria || defaults?.acceptance_criteria || defaults?.acceptanceCriteria || objective).trim();
  const launchMode = normalizeManagedThreadLaunchMode(input, defaults);
  const follow = launchMode === 'supervise';
  const requestedId = String(input?.session_id || input?.sessionId || '').trim();
  const targetSessionId = requestedId || `prom_${crypto.randomUUID()}`;
  checkNewThreadId(ownerSessionId, requestedId, { project, place });
  const requestedRoute = resolveManagedThreadModelRoute(input, defaults);
  const routeState = requestedRoute ? validateChatModelRoute(requestedRoute) : null;
  if (routeState && routeState.availability !== 'ready') {
    throw new Error(`Requested thread model route is unavailable: ${routeState.error || 'Choose a configured provider, model, and account.'}`);
  }
  // Threads are peer chats of their creator. Keep them in the same channel so
  // the originating client (mobile, desktop/web, terminal, etc.) can discover
  // them in its own chat list instead of always sending them to desktop/web.
  const ownerChannel = getSession(ownerSessionId).channel || 'web';
  const session = touchSession(targetSessionId, { channel: ownerChannel, title });
  const chatModelRoute = requestedRoute
    ? setChatModelRoute(targetSessionId, {
        providerId: routeState!.effective.providerId,
        model: routeState!.effective.model,
        ...(routeState!.effective.reasoningEffort ? { reasoningEffort: routeState!.effective.reasoningEffort } : {}),
        ...(routeState!.effective.accountId ? { accountId: routeState!.effective.accountId } : {}),
      })
    : undefined;
  const workspace = String((place ? '' : input?.workspace || defaults?.workspace) || getWorkspace(ownerSessionId)).trim();
  if (workspace) setWorkspace(targetSessionId, workspace);
  flushSession(targetSessionId);
  // Before its first turn, which already works in the project's folder.
  if (project) putInProject(project, targetSessionId);
  else if (place) setSessionComputer(targetSessionId, { id: place.computer, folder: place.folder });

  const supervision = follow && (objective || prompt)
    ? createThreadSupervision({
        ownerSessionId,
        targetSessionId,
        targetTitle: title,
        objective: objective || prompt,
        acceptanceCriteria: acceptanceCriteria || objective || prompt,
        maxReviews: input?.max_reviews ?? defaults?.max_reviews,
        maxFollowUps: input?.max_follow_ups ?? defaults?.max_follow_ups,
        maxElapsedMs: input?.max_elapsed_ms ?? defaults?.max_elapsed_ms,
        minReviewIntervalMs: input?.min_review_interval_ms ?? defaults?.min_review_interval_ms,
        maxConsecutiveNoProgress: input?.max_consecutive_no_progress ?? defaults?.max_consecutive_no_progress,
      })
    : null;
  const turnPrompt = managedPrompt(prompt, objective, follow, acceptanceCriteria, ownerSessionId);
  if (turnPrompt) {
    runDetached(deps, ownerSessionId, targetSessionId, turnPrompt, {
      supervisionId: supervision?.id,
      // Work handed to another computer reports back to the chat that handed it over.
      notifyOrigin: launchMode === 'ping' && Boolean(place) && (input?.notify_origin ?? defaults?.notify_origin) !== false,
      notifyOnComplete: launchMode === 'ping',
      notifyOnFailure: launchMode === 'ping',
    });
  }

  return {
    id: session.id,
    title,
    ...(place ? {} : { workspace }),
    ...livesIn(targetSessionId),
    started: !!turnPrompt,
    mode: launchMode,
    route: MANAGED_THREAD_LAUNCH_ROUTES[launchMode],
    launch: {
      accepted: true,
      state: turnPrompt ? 'queued' : 'idle',
      responsePending: !!turnPrompt,
      responseReceived: false,
      completionNotification: launchMode === 'ping'
        ? 'managed_thread_turn_complete'
        : launchMode === 'supervise'
          ? 'managed_thread_update:terminal'
          : null,
      notificationMode: launchMode === 'ping' ? 'ping' : launchMode === 'supervise' ? 'supervise' : 'forget',
    },
    follow,
    chatModelRoute: chatModelRoute
      ? { mode: 'explicit', override: chatModelRoute, effective: routeState!.effective, availability: 'ready' }
      : resolveChatModelRouteSource(targetSessionId).state,
    supervision,
  };
}

const THREAD_LINK_ACTION_LABELS: Record<string, string> = {
  create: 'Thread created',
  start: 'Thread created',
  create_and_ping: 'Thread created',
  create_and_forget: 'Thread created',
  create_and_supervise: 'Thread created',
  create_many: 'Thread created',
  start_many: 'Thread created',
  send: 'Thread messaged',
  chat: 'Thread messaged',
  steer: 'Thread steered',
  interrupt: 'Thread paused',
  stop: 'Thread paused',
  rename: 'Thread renamed',
  pin: 'Thread pinned',
  unpin: 'Thread unpinned',
  reopen: 'Thread reopened',
  open: 'Thread reopened',
  unsettle: 'Thread reopened',
  follow: 'Thread followed',
  revise_supervision: 'Supervision updated',
  pause_supervision: 'Supervision paused',
  resume_supervision: 'Supervision resumed',
  unfollow: 'Thread unfollowed',
};

export function buildPrometheusThreadLinksArtifact(args: any, output: any): Record<string, any> | null {
  const action = String(args?.action || '').trim().toLowerCase();
  const label = THREAD_LINK_ACTION_LABELS[action];
  if (!label || output?.ok === false || output?.deduped || output?.reopened === false) return null;
  if (output?.stopped === false && !output.droppedPendingSteers && !output.supervisions?.length && !output.goal) return null;
  if (action === 'unfollow' && !output?.supervision && !output?.cancelled?.length) return null;

  const candidates: any[] = [
    output?.session,
    ...(Array.isArray(output?.created) ? output.created : []),
    output?.supervision,
    ...(Array.isArray(output?.cancelled) ? output.cancelled : []),
    ...(Array.isArray(output?.supervisions) ? output.supervisions : []),
    output?.runtime,
  ].filter(Boolean);
  const requestedTarget = String(args?.session_id || args?.sessionId || args?.target_session_id || '').trim();
  if (requestedTarget) candidates.push({ id: requestedTarget, sessionId: requestedTarget });

  // What was sent, so the sending chat shows it too.
  const message = ['send', 'chat', 'steer'].includes(action)
    ? String(args?.message || args?.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 600) : '';
  const seen = new Set<string>();
  const items: Array<Record<string, any>> = [];
  for (const candidate of candidates) {
    const sessionId = String(
      candidate?.targetSessionId
      || candidate?.sessionId
      || candidate?.id
      || candidate?.runtime?.sessionId
      || '',
    ).trim();
    if (!sessionId || seen.has(sessionId) || !sessionExists(sessionId)) continue;
    seen.add(sessionId);
    const session = getSession(sessionId);
    const goalStatus = String(session.mainChatGoal?.status || '').trim();
    items.push({
      sessionId,
      title: getSessionDisplayTitle(session) || String(candidate?.title || sessionId),
      label,
      subtitle: goalStatus === 'active' || goalStatus === 'restarting'
        ? 'Working autonomously'
        : action === 'unfollow'
          ? 'Thread remains available'
          : 'Prometheus chat session',
      status: goalStatus || String(candidate?.status || ''),
      ...(message ? { message } : {}),
    });
  }
  if (!items.length) return null;
  return {
    id: `thread-links:${action}:${items.map((item) => item.sessionId).sort().join(',')}${message ? `:${crypto.createHash('sha1').update(message).digest('hex').slice(0, 10)}` : ''}`,
    type: 'thread_links',
    title: items.length === 1 ? label : `${items.length} threads touched`,
    items,
    createdAt: new Date().toISOString(),
  };
}

/** Exactly one of project_id / project_name must be given. Names match case-insensitively and must be unique. */
function resolveProjectLocator(args: any): Project {
  const projectId = String(args?.project_id || '').trim();
  const projectName = String(args?.project_name || '').trim();
  if (!!projectId === !!projectName) {
    throw new Error('Provide exactly one of project_id or project_name.');
  }
  const all = listProjects();
  if (projectId) {
    const project = getProject(projectId);
    if (!project) throw new Error(`Project not found: ${projectId}. Candidates: ${formatProjectCandidates(all)}`);
    return project;
  }
  const wanted = projectName.toLowerCase();
  const matches = all.filter((project) => String(project.name || '').trim().toLowerCase() === wanted);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    throw new Error(`No project named "${projectName}". Candidates: ${formatProjectCandidates(all) || 'none (create_project first)'}. Retry with project_id.`);
  }
  throw new Error(`Project name "${projectName}" is ambiguous. Matches: ${formatProjectCandidates(matches)}. Retry with project_id.`);
}

function formatProjectCandidates(projects: Project[]): string {
  return projects.map((project) => `"${project.name}" (id ${project.id})`).join(', ');
}

/** The project of a new chat, and where it works when that is another computer. */
type Belongs = { project?: Project; place?: ProjectPlace };
const inThat = (project: Project): Belongs => ({ project, place: project.place });

/**
 * Where a new chat belongs: the named project, or the one in that folder on that
 * computer, which is made when there is none yet. A computer without a folder is a
 * chat there without a project. Nothing when none is given.
 */
async function homeForNewChat(ownerSessionId: string, input: any, defaults: any): Promise<Belongs> {
  const value = (key: string): string => String(input?.[key] ?? defaults?.[key] ?? '').trim();
  if (value('project_id') || value('project_name')) {
    const project = resolveProjectLocator(value('project_id') ? { project_id: value('project_id') } : { project_name: value('project_name') });
    const wanted = value('computer').toLowerCase();
    if (wanted && ![project.place?.computer, project.place && computerName(project.place.computer)].some((name) => name?.toLowerCase() === wanted)) {
      throw new Error(`The project ${project.name} does not live on ${value('computer')}. Give the project, or computer with workspace, not both.`);
    }
    await mayHandOver(ownerSessionId, project.place);
    return inThat(project);
  }
  if (!value('computer')) return {};
  if (value('workspace')) return inThat(await projectIn(value('computer'), value('workspace'), ownerSessionId));
  const there = await chatPlace(value('computer'));
  return { place: await checkedPlace(there.computer, there.folder, ownerSessionId) };
}

function checkNewThreadId(ownerSessionId: string, id: string, { project, place }: Belongs): void {
  if (id && id === ownerSessionId) throw new Error('Cannot create work in the owner session itself.');
  if (project && id && sessionExists(id) && findProjectBySessionId(id)?.id !== project.id) throw new Error(`Chat ${id} already exists outside ${project.name}. Leave session_id out to start a new one.`);
  if (!project && place && id && sessionExists(id)) throw new Error(`Chat ${id} already exists. Leave session_id out to start a new one there.`);
}

/** Everything about a new chat that can be wrong, before any of several is started. */
function checkNewThread(input: any, defaults: any): void {
  normalizeManagedThreadLaunchMode(input, defaults);
  const route = resolveManagedThreadModelRoute(input, defaults);
  const state = route ? validateChatModelRoute(route) : null;
  if (state && state.availability !== 'ready') throw new Error(`Requested thread model route is unavailable: ${state.error || 'Choose a configured provider, model, and account.'}`);
}

function requireExistingSessionId(args: any): string {
  const sessionId = String(args?.session_id || '').trim();
  if (!sessionId) throw new Error('session_id is required.');
  if (!sessionExists(sessionId)) throw new Error(`Session not found: ${sessionId}`);
  return sessionId;
}

/** The chats that live on a computer, by its name or id. */
async function chatsOnNamed(computer: unknown): Promise<Set<string>> {
  return chatsLivingOn([(await getComputerHome()).find(String(computer)).id]);
}

export async function executePrometheusThreadOps(
  ownerSessionId: string,
  args: any,
  deps: PrometheusThreadOpsDeps,
): Promise<Record<string, any>> {
  const action = String(args?.action || '').trim().toLowerCase();
  if (!action) throw new Error('action is required.');
  const actorSessionId = String(deps.ownerSessionIdOverride || ownerSessionId || '').trim();
  const isHiddenSupervisor = !!String(deps.ownerSessionIdOverride || '').trim();
  const hiddenSupervisionId = String(deps.supervisionIdOverride || '').trim();
  const hiddenAllowedActions = new Set(['read', 'status', 'send', 'chat', 'steer', 'review_decision', 'supervision_wait']);

  if (isHiddenSupervisor && !hiddenAllowedActions.has(action)) {
    throw new Error('The hidden supervision runtime may only inspect and manage its existing target workflow.');
  }

  // Project membership actions. They are reversible and never delete a chat or a project.
  // The hidden supervisor guard above already rejects them (they are not in hiddenAllowedActions).
  if (action === 'list_projects') {
    // limit caps the chats listed per project; sessionCount always reports the full count.
    const perProject = Math.max(1, Math.min(200, Math.floor(Number(args?.limit)) || 20));
    let truncated = 0;
    const wanted = String(args?.computer || '').trim().toLowerCase();
    const all = listSidebarProjects();
    const projects = all.filter((project) => !wanted || (project.place && [project.place.computer, computerName(project.place.computer)].some((name) => name.toLowerCase() === wanted))).map((project) => {
      const more = Math.max(0, project.sessions.length - perProject);
      if (more) truncated++;
      return {
        id: project.id,
        name: project.name,
        ...(project.workspacePath ? { workspacePath: project.workspacePath } : {}),
        ...(project.place ? { computer: computerName(project.place.computer), folder: project.place.folder } : {}),
        ...(project.pinnedAt ? { pinnedAt: project.pinnedAt } : {}),
        sessionCount: project.sessions.length,
        sessions: project.sessions.slice(0, perProject).map((sess) => ({ id: sess.id, title: sess.title })),
        ...(more ? { moreSessions: more } : {}),
      };
    });
    return {
      projects,
      sessionsPerProjectLimit: perProject,
      ...(truncated ? { note: `${truncated} project(s) have more chats than shown (see moreSessions). Pass a larger limit (max 200) to list more chats per project.` } : {}),
    };
  }

  if (action === 'reorder_projects') {
    if (args.project_name !== undefined || !reorderProjectSidebar(args.ordered_ids, args.project_id)) {
      throw new Error('Give distinct project IDs, or project_id and distinct chat IDs from that project.');
    }
    return { reordered: args.ordered_ids.length };
  }

  if (action === 'create_project') {
    const title = String(args?.title || '').trim();
    if (!title) throw new Error('create_project requires a non-empty title.');
    if (args?.computer) {
      const there = await projectIn(String(args.computer), String(args?.workspace || ''), actorSessionId, title);
      return { project: { id: there.id, name: there.name, computer: computerName(there.place!.computer), folder: there.place!.folder } };
    }
    const workspace = resolveAllowedProjectDirectory(args?.workspace);
    const project = createProject(title, workspace);
    return { project: { id: project.id, name: project.name } };
  }

  if (action === 'move_to_project') {
    const sessionId = requireExistingSessionId(args);
    const target = resolveProjectLocator(args);
    const previousOwner = findProjectBySessionId(sessionId);
    const moved = attachSessionToProject(target.id, sessionId);
    if (!moved) throw new Error(`Project not found: ${target.id}`);
    return {
      sessionId,
      project: { id: moved.id, name: moved.name },
      ...(previousOwner && previousOwner.id !== moved.id ? { movedFromProjectId: previousOwner.id } : {}),
    };
  }

  if (action === 'remove_from_project') {
    const sessionId = requireExistingSessionId(args);
    const owner = findProjectBySessionId(sessionId);
    if (!owner || !detachSessionFromProject(owner.id, sessionId)) {
      return { removed: false, reason: 'not_in_project', sessionId };
    }
    return { removed: true, sessionId, projectId: owner.id };
  }

  if (action === 'list') {
    const state = normalizeThreadSessionState(args);
    const page: any = listSessionSummaries({
      channel: args?.channel || undefined,
      includeAutomated: args?.include_automated === true,
      state,
      // A computer is asked about as a whole, whichever app its chats began in.
      ...(args?.computer ? { only: await chatsOnNamed(args.computer), scope: 'all' as const } : {}),
      limit: Math.max(1, Math.min(200, Number(args?.limit) || 50)),
      offset: Math.max(0, Number(args?.offset) || 0),
    });
    return {
      state,
      ...page,
      sessions: page.sessions.map(args?.verbose === true ? sessionSummaryWithRuntime : compactSessionSummary),
    };
  }

  if (action === 'find' || action === 'search') {
    const query = String(args?.query || args?.q || '').trim();
    if (!query) throw new Error('query is required.');
    const state = normalizeThreadSessionState(args);
    const search = await searchSessionSummariesInWorker(query, {
      channel: args?.channel || undefined,
      state,
      includeAutomated: args?.include_automated === true,
      limit: Math.max(1, Math.min(200, Number(args?.limit) || 50)),
    });
    return {
      query,
      state,
      sessions: search.results.map(args?.verbose === true ? sessionSummaryWithRuntime : compactSessionSummary),
      search: search.diagnostics,
    };
  }

  if (action === 'create' || action === 'start' || ['create_and_ping', 'create_and_forget', 'create_and_supervise'].includes(action)) {
    const launchMode = action === 'create_and_ping'
      ? 'ping'
      : action === 'create_and_forget'
        ? 'forget'
        : action === 'create_and_supervise'
          ? 'supervise'
          : undefined;
    const createArgs = launchMode ? { ...args, launch_mode: launchMode } : args;
    return { session: createManagedThread(ownerSessionId, createArgs, createArgs, deps, await homeForNewChat(actorSessionId, createArgs, undefined)) };
  }

  if (action === 'create_many' || action === 'start_many' || ['create_many_and_ping', 'create_many_and_forget', 'create_many_and_supervise'].includes(action)) {
    const inputs = Array.isArray(args?.threads) ? args.threads.slice(0, 24) : [];
    if (!inputs.length) throw new Error('threads must contain at least one thread specification.');
    const launchMode = action === 'create_many_and_ping'
      ? 'ping'
      : action === 'create_many_and_forget'
        ? 'forget'
        : action === 'create_many_and_supervise'
          ? 'supervise'
          : undefined;
    const defaults = launchMode ? { ...args, launch_mode: launchMode } : args;
    // All of them first, so none has started when one cannot.
    const homes: Belongs[] = [];
    for (const input of inputs) checkNewThread(input, defaults);
    for (const input of inputs) homes.push(await homeForNewChat(actorSessionId, input, args));
    const ids = inputs.map((input: any) => String(input?.session_id || input?.sessionId || '').trim());
    ids.forEach((id: string, i: number) => {
      checkNewThreadId(ownerSessionId, id, homes[i]);
      if (id && ids.indexOf(id) !== i) throw new Error(`Two of the new threads have the session_id ${id}.`);
    });
    const created = inputs.map((input: any, i: number) => createManagedThread(ownerSessionId, input, defaults, deps, homes[i]));
    return { created, count: created.length };
  }

  if (action === 'supervision_wait') {
    const supervisionId = String(args?.supervision_id || '').trim();
    if (!supervisionId) throw new Error('supervision_id is required.');
    if (isHiddenSupervisor && hiddenSupervisionId && supervisionId !== hiddenSupervisionId) {
      throw new Error('The hidden supervision runtime may only wait on its own supervision.');
    }
    const current = getThreadSupervision(supervisionId);
    if (!current || current.ownerSessionId !== actorSessionId) throw new Error('Supervision not found.');
    const afterEventId = String(args?.after_event_id || args?.afterEventId || '').trim() || undefined;
    const waitBudgetMs = Math.max(1_000, Math.min(30 * 60_000, Math.floor(Number(args?.timeout_ms || args?.timeoutMs) || 10 * 60_000)));
    const waitDeadline = Date.now() + waitBudgetMs;
    let wait = await waitForThreadSupervisionUpdate({
      ownerSessionId: actorSessionId,
      supervisionId,
      afterEventId,
      timeoutMs: waitBudgetMs,
      signal: deps.abortSignal?.signal,
    });
    let candidate = wait.supervision;
    let leased: ThreadSupervision | null = null;
    // Keep the model inside this blocking tool call while the review throttle
    // is active. If a newer target event arrives during the throttle, recheck
    // that event in the same supervisor runtime instead of returning control
    // to the model for a redundant full generation.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (!wait.ready && !wait.timedOut) break;
      if (candidate?.status !== 'active' || !candidate.pendingReview || !candidate.pendingEvent) break;
      leased = leaseThreadSupervisionReview({
        ownerSessionId: actorSessionId,
        supervisionId,
        eventId: candidate.pendingEvent.id,
        broadcast: deps.broadcastWS,
      });
      if (leased) break;
      // A review interval is a supervisor throttle, not a reason to wake the
      // model and create another full generation. Keep this tool call blocked
      // until the interval elapses or a newer target event wakes it.
      if (candidate.lastReviewAt) {
        const retryAfterMs = Math.max(1000, candidate.minReviewIntervalMs - (Date.now() - candidate.lastReviewAt));
        const remainingMs = waitDeadline - Date.now();
        if (remainingMs <= 0) break;
        wait = await waitForThreadSupervisionUpdate({
          ownerSessionId: actorSessionId,
          supervisionId,
          afterEventId: candidate.pendingEvent.id,
          timeoutMs: Math.min(retryAfterMs, remainingMs),
          signal: deps.abortSignal?.signal,
        });
        candidate = wait.supervision;
        continue;
      }
      break;
    }
    if (leased) {
      return {
        wait: { ready: true, eventId: leased.leasedEventId, status: leased.status },
        supervision: leased,
      };
    }
    if (!wait.ready || !candidate || candidate.status !== 'active') {
      return {
        wait: {
          ready: false,
          timedOut: wait.timedOut === true,
          status: candidate?.status || 'missing',
        },
        supervision: candidate,
      };
    }
    const latest = getThreadSupervision(supervisionId);
    if (!latest || latest.status !== 'active') {
      return { wait: { ready: false, status: latest?.status || 'missing' }, supervision: latest };
    }
    if (!latest.pendingReview || !latest.pendingEvent) {
      return {
        wait: {
          ready: false,
          timedOut: wait.timedOut === true,
          status: latest.status,
        },
        supervision: latest,
      };
    }
    return { wait: { ready: false, throttled: true, status: latest.status }, supervision: latest };
  }

  if (action === 'supervisions' || action === 'followed') {
    return {
      supervisions: listThreadSupervisions({
        ownerSessionId: args?.all_owners === true ? undefined : actorSessionId,
        status: args?.status || undefined,
        includeTerminal: args?.include_terminal !== false,
        limit: args?.limit,
      }),
    };
  }

  if (action === 'review_decision') {
    const supervisionId = String(args?.supervision_id || '').trim();
    if (isHiddenSupervisor && hiddenSupervisionId && supervisionId !== hiddenSupervisionId) {
      throw new Error('The hidden supervision runtime may only resolve its own supervision.');
    }
    return {
      supervision: resolveThreadSupervisionReview({
        ownerSessionId: actorSessionId,
        supervisionId,
        reviewEventId: String(args?.review_event_id || '').trim(),
        decision: args?.decision,
        progressMade: args?.progress_made,
        reason: String(args?.reason || '').trim(),
        evidence: Array.isArray(args?.evidence) ? args.evidence : [],
        broadcast: deps.broadcastWS,
      }),
    };
  }

  if (action === 'revise_supervision') {
    const supervisionId = String(args?.supervision_id || '').trim();
    if (!supervisionId) throw new Error('supervision_id is required.');
    return { supervision: reviseThreadSupervision({
      ownerSessionId: actorSessionId,
      supervisionId,
      objective: args?.objective,
      acceptanceCriteria: args?.acceptance_criteria || args?.acceptanceCriteria,
    }) };
  }

  if (action === 'pause_supervision') {
    const supervisionId = String(args?.supervision_id || '').trim();
    const current = getThreadSupervision(supervisionId);
    if (!current || current.ownerSessionId !== actorSessionId) throw new Error('Supervision not found.');
    return { supervision: pauseThreadSupervision(supervisionId, String(args?.reason || 'Paused by supervising user.')) };
  }

  if (action === 'resume_supervision') {
    const supervisionId = String(args?.supervision_id || '').trim();
    return { supervision: resumeThreadSupervision(supervisionId, actorSessionId) };
  }

  const targetSessionId = String(args?.session_id || args?.sessionId || args?.target_session_id || '').trim();
  if (!targetSessionId && action !== 'unfollow') throw new Error('session_id is required.');
  if (targetSessionId === actorSessionId) throw new Error('Peer-thread operations cannot target the current owner session.');
  if (targetSessionId && !sessionExists(targetSessionId)) throw new Error(`Session not found: ${targetSessionId}`);
  if (isHiddenSupervisor && targetSessionId) {
    // A supervisor is bound to one supervision, so checking its chat needs no id. Messaging it still does.
    const boundId = action === 'read' || action === 'status' ? hiddenSupervisionId : '';
    const supervisionId = String(args?.supervision_id || args?.supervisionId || boundId).trim();
    if (hiddenSupervisionId && supervisionId !== hiddenSupervisionId) {
      throw new Error('The hidden supervision runtime may only target its own managed thread.');
    }
    const supervised = getThreadSupervision(supervisionId);
    if (!supervised || supervised.ownerSessionId !== actorSessionId || supervised.targetSessionId !== targetSessionId) {
      throw new Error('The hidden supervision runtime may only target its own managed thread.');
    }
  }

  if (['send', 'chat', 'steer', 'follow'].includes(action)) await mayHandOver(actorSessionId, placeOf(targetSessionId), deps.abortSignal?.signal);

  if (action === 'read' || action === 'status') {
    return {
      session: sessionSnapshot(targetSessionId, action === 'read' || args?.include_history === true, Number(args?.history_limit) || 60, args?.verbose === true),
      supervisions: listThreadSupervisions({ targetSessionId, includeTerminal: true }),
    };
  }

  if (action === 'rename') {
    const title = String(args?.title || '').trim();
    if (!title) throw new Error('title is required.');
    return { session: renameSession(targetSessionId, title) };
  }

  if (action === 'pin' || action === 'unpin') {
    return { session: setSessionPinned(targetSessionId, action === 'pin') };
  }

  if (action === 'reopen' || action === 'open' || action === 'unsettle') {
    const wasSettled = !!getSession(targetSessionId).settledAt;
    const session = unsettleSessionSafely(targetSessionId);
    deps.broadcastWS?.({
      type: 'session_state_changed',
      sessionId: targetSessionId,
      state: 'active',
      session,
      source: 'thread_ops',
      reason: 'manual_reopen',
    });
    return { session, state: 'active', reopened: wasSettled, alreadyActive: !wasSettled };
  }

  if (action === 'steer') {
    const message = String(args?.message || args?.prompt || '').trim();
    if (!message) throw new Error('message is required.');
    const supervision = assertThreadSupervisionFollowUpAllowed({
      ownerSessionId: actorSessionId,
      targetSessionId,
      supervisionId: args?.supervision_id,
      broadcast: deps.broadcastWS,
    });
    const fingerprint = followUpFingerprint(targetSessionId, message);
    if (supervision && isThreadSupervisionFollowUpDuplicate(supervision.id, fingerprint)) {
      return { ok: true, deduped: true, supervision: getThreadSupervision(supervision.id) };
    }
    // Queued but not started yet: fold the steer into the prompt it will run.
    const pendingRun = pendingDetachedRuns.get(targetSessionId);
    if (pendingRun && !pendingRun.cancelled) {
      const durable = readDurableDetachedTurns().find((item) => item.targetSessionId === targetSessionId && item.queuedAt === pendingRun.queuedAt);
      if (durable) saveDurableDetachedTurn({ ...durable, steers: [...pendingRun.steers, message] });
      pendingRun.steers.push(message);
      if (supervision) commitThreadSupervisionFollowUp(supervision.id, fingerprint);
      return { ok: true, queued: true, appliedTo: 'queued_run_prompt', sessionId: targetSessionId };
    }
    const result = steerTargetThread(actorSessionId, targetSessionId, message, {
      kind: args?.kind || 'correction',
      requiresResponse: args?.requires_response !== false,
    });
    if (!result.ok) throw new Error(result.error || 'Could not steer target thread.');
    if (supervision) commitThreadSupervisionFollowUp(supervision.id, fingerprint);
    return result;
  }

  if (action === 'send' || action === 'chat') {
    const message = String(args?.message || args?.prompt || '').trim();
    if (!message) throw new Error('message is required.');
    if (activeRuntimeForSession(targetSessionId)) {
      throw new Error('Target thread is currently running. Use action="steer" to message it live.');
    }
    if (getPendingDetachedRun(targetSessionId)) {
      throw new Error('Target thread already has a queued run that has not started yet. Use action="steer" to add to it.');
    }
    if (!deps.runInteractiveTurn) throw new Error('Interactive turn runtime is unavailable.');
    const supervision = assertThreadSupervisionFollowUpAllowed({
      ownerSessionId: actorSessionId,
      targetSessionId,
      supervisionId: args?.supervision_id,
      broadcast: deps.broadcastWS,
    });
    const fingerprint = followUpFingerprint(targetSessionId, message);
    if (supervision && isThreadSupervisionFollowUpDuplicate(supervision.id, fingerprint)) {
      return { queued: false, deduped: true, supervision: getThreadSupervision(supervision.id) };
    }
    if (args?.wait === true) {
      const result = await deps.runInteractiveTurn(
        message,
        targetSessionId,
        () => undefined,
        undefined,
        undefined,
        `[PEER SESSION CONTEXT]\nMessage sent by Prometheus session ${actorSessionId}. Reply and act in this target thread.`,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { channel: 'system', surface: 'automation', device: 'server', source: 'peer_session', chatId: actorSessionId, label: 'Prometheus peer thread' },
      );
      if (supervision) commitThreadSupervisionFollowUp(supervision.id, fingerprint);
      return { queued: false, completed: true, result };
    }
    runDetached(deps, actorSessionId, targetSessionId, message, {
      supervisionId: supervision?.id,
      notifyOrigin: args?.notify_origin !== false,
      notifyOnComplete: !supervision,
      notifyOnFailure: !supervision,
    });
    if (supervision) commitThreadSupervisionFollowUp(supervision.id, fingerprint);
    return { queued: true, sessionId: targetSessionId };
  }

  if (action === 'follow') {
    const objective = String(args?.objective || args?.prompt || '').trim();
    if (!objective) throw new Error('objective is required.');
    const target = getSession(targetSessionId);
    const supervision = createThreadSupervision({
      ownerSessionId: actorSessionId,
      targetSessionId,
      targetTitle: getSessionDisplayTitle(target),
      objective,
      acceptanceCriteria: String(args?.acceptance_criteria || args?.acceptanceCriteria || objective).trim(),
      maxReviews: args?.max_reviews,
      maxFollowUps: args?.max_follow_ups,
      maxElapsedMs: args?.max_elapsed_ms,
      minReviewIntervalMs: args?.min_review_interval_ms,
      maxConsecutiveNoProgress: args?.max_consecutive_no_progress,
    });
    if (!target.mainChatGoal || !['active', 'restarting'].includes(target.mainChatGoal.status)) {
      if (activeRuntimeForSession(targetSessionId)) {
        const steer = steerTargetThread(actorSessionId, targetSessionId,
          `After the current turn, continue autonomously until this objective is complete: ${objective}`,
          { kind: 'constraint', requiresResponse: true });
        return { supervision, activation: steer };
      }
      runDetached(deps, actorSessionId, targetSessionId, `/goal ${objective}`, {
        supervisionId: supervision.id,
      });
    }
    return { supervision, activation: { queued: true } };
  }

  if (action === 'unfollow') {
    const supervisionId = String(args?.supervision_id || '').trim();
    if (supervisionId) {
      const current = getThreadSupervision(supervisionId);
      if (!current || (current.ownerSessionId !== actorSessionId && args?.all_owners !== true)) {
        throw new Error('Supervision not found.');
      }
      return { supervision: cancelThreadSupervision(supervisionId) };
    }
    const target = String(args?.session_id || args?.target_session_id || '').trim();
    const records = listThreadSupervisions({ ownerSessionId: actorSessionId, targetSessionId: target, status: 'active' });
    return { cancelled: records.map((record) => cancelThreadSupervision(record.id)).filter(Boolean) };
  }

  if (action === 'interrupt' || action === 'stop') {
    const reason = String(args?.reason || 'Paused by supervising Prometheus thread').trim();
    const runtimes = listLiveRuntimes().filter((runtime) => String(runtime.sessionId || '') === targetSessionId);
    const aborted = runtimes.map((runtime) => abortLiveRuntime(runtime.id));
    // Runs that were accepted but had not registered a runtime yet. These were
    // stopped by other paths before but reported as `aborted: []`.
    const cancelledQueued: string[] = [];
    const pendingRun = pendingDetachedRuns.get(targetSessionId);
    if (pendingRun && !pendingRun.cancelled) {
      removeDurableDetachedTurn(targetSessionId, pendingRun.queuedAt);
      pendingRun.cancelled = true;
      pendingRun.cancelReason = reason;
      cancelledQueued.push('queued_run');
    }
    const droppedSteers = clearStartingSessionSteers(targetSessionId);
    const goalResult = handleMainChatGoalCommand(targetSessionId, `/goal pause ${reason}`);
    const supervisions = listThreadSupervisions({ ownerSessionId: actorSessionId, targetSessionId, status: 'active' })
      .map((record) => cancelThreadSupervision(record.id))
      .filter(Boolean);
    const stoppedRuntimes = aborted.filter((entry: any) => entry?.ok).length;
    const stopped = stoppedRuntimes > 0 || cancelledQueued.length > 0;
    return {
      stopped,
      summary: stopped
        ? `Stopped ${stoppedRuntimes} running turn(s)${cancelledQueued.length ? ' and cancelled a queued run before it started' : ''}.`
        : 'Nothing was running or queued for this thread.',
      aborted,
      cancelledQueued,
      droppedPendingSteers: droppedSteers,
      goal: goalResult.goal,
      supervisions,
    };
  }

  throw new Error(`Unsupported prometheus_thread_ops action: ${action}`);
}
