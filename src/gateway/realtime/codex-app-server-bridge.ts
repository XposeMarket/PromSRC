import { ChildProcessWithoutNullStreams, spawn, spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { randomUUID } from 'crypto';
import os from 'os';
import path from 'path';

type JsonRpcId = string | number;

type PendingRequest = {
  method: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

type NotificationWaiter = {
  methods: Set<string>;
  predicate: (params: any) => boolean;
  resolve: (message: { method: string; params: any }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type CodexRealtimeBridgeStatus = {
  available: boolean;
  executable?: string;
  accountType?: string;
  planType?: string;
  runtimeVersion?: string;
  voices?: any;
  realtimeVersion?: string;
  voiceVersion?: string;
  activeVoices?: string[];
  defaultVoice?: string;
  /** Model the next connect will try first (or the one that last succeeded). */
  realtimeModel?: string;
  realtimeModelCandidates?: string[];
  error?: string;
};

export type CodexRealtimeBridgeSession = {
  sessionId: string;
  threadId: string;
  sdp: string;
  realtimeSessionId?: string;
  realtimeReady?: boolean;
  voice?: string;
  realtimeVersion?: string;
  voiceVersion?: string;
  /** Codex Live model that actually accepted this session. */
  model?: string;
  /** Preferred models that were rejected before `model` was accepted. */
  modelFallbackFrom?: string[];
};

export type CodexRealtimeBridgeEvent = {
  id: number;
  method: string;
  params: any;
};

type RealtimeEventWaiter = {
  afterId: number;
  resolve: (events: CodexRealtimeBridgeEvent[]) => void;
  timer: NodeJS.Timeout;
};

type BridgeSessionState = {
  threadId: string;
  ownerSessionId: string;
  lookupEnabled?: boolean;
  managed?: boolean;
  inputText?: string;
  syntheticFinal?: string;
  pendingSpeech?: number;
  ambiguousStarts?: number;
  delegated?: { speech: number; turn: string };
  lastLookup?: number;
  events: CodexRealtimeBridgeEvent[];
  eventWaiters: Set<RealtimeEventWaiter>;
  // Last upstream event or client poll. A session nobody polls and that emits
  // nothing is an abandoned tab/app; it is stopped so it cannot keep an
  // upstream realtime session (and its usage) open forever.
  lastActivityAt: number;
};

const REALTIME_SESSION_IDLE_MS = Math.max(60_000, Number(process.env.PROMETHEUS_CODEX_REALTIME_IDLE_MS || 600_000) || 600_000);

type PendingDynamicToolRequest = {
  requestId: JsonRpcId;
  threadId: string;
  callId: string;
  timer: NodeJS.Timeout;
};

const REQUEST_TIMEOUT_MS = Math.max(5_000, Number(process.env.PROMETHEUS_CODEX_RPC_TIMEOUT_MS || 20_000) || 20_000);
const REALTIME_START_TIMEOUT_MS = Math.max(10_000, Number(process.env.PROMETHEUS_CODEX_REALTIME_START_TIMEOUT_MS || 45_000) || 45_000);
const STATUS_CACHE_TTL_MS = Math.max(2_000, Number(process.env.PROMETHEUS_CODEX_STATUS_CACHE_TTL_MS || 15_000) || 15_000);
const REALTIME_CONVERSATION_VERSION = 'v3';
// Codex Live model order. GPT-Live-1.1 (2026-10-15) is preferred; GPT-Live-1
// stays as the guaranteed fallback because ChatGPT-OAuth accounts reject model
// IDs the upstream Codex realtime service has not enabled for them yet
// ("Field `session.model` is not allowed for this Codex realtime session").
export const CODEX_REALTIME_PREFERRED_MODEL = 'gpt-live-1.1-codex';
export const CODEX_REALTIME_FALLBACK_MODEL = 'gpt-live-1-codex';
const REALTIME_MODEL_RETRY_MS = Math.max(
  60_000,
  Number(process.env.PROMETHEUS_CODEX_REALTIME_MODEL_RETRY_MS || 30 * 60_000) || 30 * 60_000,
);
const MIN_CODEX_LIVE_VERSION = [0, 149, 1] as const;
const REALTIME_MODEL_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,80}$/;

/**
 * Ordered Codex Live models to try. `PROMETHEUS_CODEX_REALTIME_MODELS`
 * (comma-separated) or `PROMETHEUS_CODEX_REALTIME_MODEL` override the preferred
 * models; GPT-Live-1 is always appended last as the fallback.
 */
export function codexRealtimeModelCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = String(env.PROMETHEUS_CODEX_REALTIME_MODELS || env.PROMETHEUS_CODEX_REALTIME_MODEL || '')
    .split(',')
    .map((model) => model.trim())
    .filter((model) => REALTIME_MODEL_ID_PATTERN.test(model));
  const preferred = configured.length ? configured : [CODEX_REALTIME_PREFERRED_MODEL];
  return [...new Set([...preferred.filter((model) => model !== CODEX_REALTIME_FALLBACK_MODEL), CODEX_REALTIME_FALLBACK_MODEL])];
}

/** True when the upstream rejected the requested model rather than failing for another reason. */
export function isCodexRealtimeModelRejection(message: string): boolean {
  const text = String(message || '');
  return /session\.model[`'"]?\s+is not allowed/i.test(text)
    || /model[`'"\s][^\n]{0,80}\b(?:is not supported|not supported|is not allowed|does not exist|not found|unknown|invalid)\b/i.test(text)
    || /\b(?:unknown|unsupported|invalid)\s+(?:realtime\s+)?model\b/i.test(text);
}

/**
 * Pick the voice catalog for Frameless Bidi v3. Codex 0.163+ advertises a `v3`
 * catalog (original Codex voices plus the GPT-Live-1.1 voices); older runtimes
 * only expose `v1`, which v3 sessions also accept.
 */
export function selectCodexRealtimeVoiceCatalog(voices: any): { version: string; activeVoices: string[]; defaultVoice: string } {
  const clean = (list: unknown) => (Array.isArray(list) ? list.map((voice) => String(voice || '').trim()).filter(Boolean) : []);
  const v3 = clean(voices?.v3);
  const v1 = clean(voices?.v1);
  const useV3 = v3.length > 0;
  const activeVoices = useV3 ? v3 : v1;
  const advertised = String(voices?.defaultV3 || voices?.defaultV1 || '').trim();
  return {
    version: useV3 ? 'v3' : 'v1',
    activeVoices,
    defaultVoice: activeVoices.includes(advertised) ? advertised : (activeVoices.includes('cove') ? 'cove' : (activeVoices[0] || '')),
  };
}

function detectCodexRuntimeVersion(executable: string): string {
  const useShell = process.platform === 'win32' && /\.cmd$/i.test(executable);
  const result = spawnSync(executable, ['--version'], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
    shell: useShell,
  });
  return String(result.stdout || result.stderr || '').match(/\b(\d+\.\d+\.\d+(?:-[^\s]+)?)\b/)?.[1] || '';
}

function supportsCodexLiveV3(version: string): boolean {
  const parts = String(version).match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!parts) return true;
  const actual = parts.slice(1).map(Number);
  for (let index = 0; index < MIN_CODEX_LIVE_VERSION.length; index += 1) {
    if (actual[index] !== MIN_CODEX_LIVE_VERSION[index]) {
      return actual[index] > MIN_CODEX_LIVE_VERSION[index];
    }
  }
  return true;
}

function executableCandidates(): string[] {
  const candidates: string[] = [];
  const configured = String(process.env.PROMETHEUS_CODEX_BIN || '').trim();
  if (configured) candidates.push(configured);

  const resourcesPath = String((process as any).resourcesPath || '').trim();
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'codex.exe'));
    candidates.push(path.join(resourcesPath, 'codex'));
  }

  if (process.platform === 'win32') {
    const appData = String(process.env.APPDATA || '').trim();
    if (appData) {
      const npmRoot = path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'node_modules');
      candidates.push(path.join(npmRoot, '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'));
      candidates.push(path.join(npmRoot, '@openai', 'codex-win32-arm64', 'vendor', 'aarch64-pc-windows-msvc', 'bin', 'codex.exe'));
      candidates.push(path.join(appData, 'npm', 'codex.cmd'));
    }
  }

  if (process.platform === 'darwin') {
    // macOS app bundles do not add their embedded executables to PATH. A
    // gateway launched independently from ChatGPT/Codex therefore cannot
    // resolve plain `codex`, even though the desktop app is installed and
    // authenticated. Search the standard per-user and system app locations so
    // Realtime voice can reuse that OAuth session automatically on launch.
    const applicationRoots = [
      path.join(os.homedir(), 'Applications'),
      '/Applications',
    ];
    for (const applicationRoot of applicationRoots) {
      candidates.push(path.join(applicationRoot, 'ChatGPT.app', 'Contents', 'Resources', 'codex'));
      candidates.push(path.join(applicationRoot, 'Codex.app', 'Contents', 'Resources', 'codex'));
    }
  }

  candidates.push(process.platform === 'win32' ? 'codex.cmd' : 'codex');
  return [...new Set(candidates)];
}

function resolveCodexExecutable(): string {
  const candidates = executableCandidates();
  return candidates.find((candidate) => path.isAbsolute(candidate) && existsSync(candidate))
    || candidates[candidates.length - 1];
}

function rpcError(method: string, value: any): Error {
  const message = String(value?.message || value?.error?.message || value || `Codex app-server request failed: ${method}`);
  const error = new Error(message);
  (error as any).code = value?.code ?? value?.error?.code;
  (error as any).data = value?.data ?? value?.error?.data;
  return error;
}

export function normalizeRealtimeSdp(value: unknown): string {
  const sdp = String(value || '').replace(/\r\n|\r|\n/g, '\n').replace(/\s+$/g, '');
  return sdp ? `${sdp.replace(/\n/g, '\r\n')}\r\n` : '';
}

export class CodexAppServerBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private executable = '';
  private runtimeVersion = '';
  private nextId = 1;
  private stdoutBuffer = '';
  private pending = new Map<JsonRpcId, PendingRequest>();
  private notificationWaiters = new Set<NotificationWaiter>();
  private starting: Promise<void> | null = null;
  private sessions = new Map<string, BridgeSessionState>();
  // Realtime starts emitting notifications while the SDP exchange is still in
  // flight. Keep the small pre-session tail by thread ID, then adopt it once a
  // browser-facing session ID has been created.
  private pendingRealtimeEvents = new Map<string, CodexRealtimeBridgeEvent[]>();
  private pendingDynamicToolRequests = new Map<string, PendingDynamicToolRequest>();
  private nextRealtimeEventId = 1;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;

  private lastIdleSweepAt = 0;

  /** Client keepalive for connected sessions that do not poll events (Voice Room standby). */
  touchRealtimeSessions(sessionIds: string[]): number {
    let touched = 0;
    for (const id of sessionIds) {
      const session = this.sessions.get(String(id || '').trim());
      if (!session) continue;
      session.lastActivityAt = Date.now();
      touched += 1;
    }
    return touched;
  }

  claimLookup(bridgeId: string, owner: string, requestId: string, itemId: string) {
    const session = this.sessions.get(bridgeId);
    const pending = this.pendingDynamicToolRequests.get(requestId);
    if (!session?.lookupEnabled || session.ownerSessionId !== owner || !pending || pending.threadId !== session.threadId) return;
    const events = [...session.events].reverse();
    const call = events.find(e => e.method === 'thread/realtime/tool/call' && e.params?.requestId === requestId && e.params.tool === 'voice_lookup');
    const speech = events.find(e => e.method === 'thread/realtime/transcript/done' && e.params?.role === 'user');
    if (!call || !speech || session.delegated?.speech !== speech.id || session.delegated.turn !== call.params.turnId || speech.id >= call.id || speech.id <= (session.lastLookup || 0) || itemId !== `spoken:bridge:${session.threadId}:${speech.id}` || !speech.params.text) return;
    session.lastLookup = speech.id;
    return { transcript: String(speech.params.text), input: call.params.arguments };
  }

  hasRealtimeSession(sessionId: string): boolean {
    return this.sessions.has(String(sessionId || '').trim());
  }

  private ensureIdleSweep(): void {
    if (this.idleSweepTimer) return;
    this.lastIdleSweepAt = Date.now();
    this.idleSweepTimer = setInterval(() => {
      const now = Date.now();
      const late = now - this.lastIdleSweepAt > 150_000;
      this.lastIdleSweepAt = now;
      if (late) {
        // The machine slept or the event loop stalled: clients could not poll
        // either, so give every session a fresh window instead of expiring it.
        for (const session of this.sessions.values()) session.lastActivityAt = now;
        return;
      }
      const cutoff = now - REALTIME_SESSION_IDLE_MS;
      for (const [sessionId, session] of [...this.sessions]) {
        if (session.lastActivityAt > cutoff) continue;
        console.warn('[codex-realtime-bridge] Stopping abandoned realtime session (no client poll or upstream event):', sessionId);
        void this.stopRealtimeSession(sessionId);
      }
      if (!this.sessions.size && this.idleSweepTimer) {
        clearInterval(this.idleSweepTimer);
        this.idleSweepTimer = null;
      }
    }, 60_000);
    this.idleSweepTimer.unref?.();
  }
  private cachedStatus: { value: CodexRealtimeBridgeStatus; at: number } | null = null;
  // model -> time it was last rejected upstream; skipped until REALTIME_MODEL_RETRY_MS passes.
  private rejectedRealtimeModels = new Map<string, number>();
  private lastRealtimeModel = '';

  private async ensureStarted(): Promise<void> {
    if (this.child && !this.child.killed) return;
    if (this.starting) return this.starting;
    this.starting = this.startProcess().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startProcess(): Promise<void> {
    this.executable = resolveCodexExecutable();
    const useShell = process.platform === 'win32' && /\.cmd$/i.test(this.executable);
    this.runtimeVersion = detectCodexRuntimeVersion(this.executable);
    if (!supportsCodexLiveV3(this.runtimeVersion)) {
      throw new Error(
        `Codex ${this.runtimeVersion} is too old for Codex Voice/Live v3. `
        + 'Upgrade @openai/codex to 0.149.1 or newer; refusing to fall back to public Realtime Voice v2.',
      );
    }
    const child = spawn(
      this.executable,
      ['app-server', '--listen', 'stdio://', '--enable', 'realtime_conversation'],
      {
        cwd: process.cwd(),
        env: process.env,
        windowsHide: true,
        shell: useShell,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    this.child = child;
    this.stdoutBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.consumeStdout(chunk));
    child.stderr.on('data', (chunk: string) => {
      const message = String(chunk || '').trim();
      if (message) console.warn('[codex-realtime-bridge]', message.slice(0, 2000));
    });
    child.on('error', (error) => this.handleProcessEnd(error));
    child.on('exit', (code, signal) => {
      this.handleProcessEnd(new Error(`Codex app-server exited (${signal || code || 'unknown'}).`));
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Codex app-server did not start in time.')), 5_000);
      const onSpawn = () => {
        clearTimeout(timer);
        child.off('error', onError);
        resolve();
      };
      const onError = (error: Error) => {
        clearTimeout(timer);
        child.off('spawn', onSpawn);
        reject(error);
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
    });

    await this.request('initialize', {
      clientInfo: { name: 'prometheus-realtime-bridge', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized', {});
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    while (true) {
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      try {
        this.handleMessage(JSON.parse(line));
      } catch (error: any) {
        console.warn('[codex-realtime-bridge] Ignored malformed app-server output:', error?.message || error);
      }
    }
  }

  private handleMessage(message: any): void {
    if (message && Object.prototype.hasOwnProperty.call(message, 'id')) {
      const id = message.id as JsonRpcId;
      const method = String(message?.method || '');
      if (method) {
        if (method === 'item/tool/call') this.captureDynamicToolRequest(id, message.params);
        return;
      }
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(rpcError(pending.method, message.error));
      else pending.resolve(message.result);
      return;
    }

    const method = String(message?.method || '');
    if (!method) return;
    this.captureRealtimeEvent(method, message.params);
    for (const waiter of [...this.notificationWaiters]) {
      if (!waiter.methods.has(method) || !waiter.predicate(message.params)) continue;
      this.notificationWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve({ method, params: message.params });
    }
  }

  private captureDynamicToolRequest(requestId: JsonRpcId, params: any): void {
    const threadId = String(params?.threadId || '').trim();
    const callId = String(params?.callId || '').trim();
    const tool = String(params?.tool || '').trim();
    if (!threadId || !callId || !tool) {
      this.write({
        id: requestId,
        result: {
          contentItems: [{ type: 'inputText', text: 'Invalid Prometheus voice tool request.' }],
          success: false,
        },
      });
      return;
    }
    if (tool === 'voice_lookup') {
      const session = [...this.sessions.values()].find(s => s.threadId === threadId);
      if (!session?.lookupEnabled || !session.delegated || session.delegated.turn !== params.turnId || session.delegated.speech <= (session.lastLookup || 0)) {
        this.write({ id: requestId, result: { success: false, contentItems: [{ type: 'inputText', text: 'Expired voice turn.' }] } });
        return;
      }
    }
    const requestKey = String(requestId);
    const prior = this.pendingDynamicToolRequests.get(requestKey);
    if (prior) clearTimeout(prior.timer);
    const timer = setTimeout(() => {
      const pending = this.pendingDynamicToolRequests.get(requestKey);
      if (!pending) return;
      this.pendingDynamicToolRequests.delete(requestKey);
      try {
        this.write({
          id: requestId,
          result: {
            contentItems: [{ type: 'inputText', text: 'Prometheus voice tool timed out before returning a result.' }],
            success: false,
          },
        });
      } catch {}
    }, Math.max(30_000, Number(process.env.PROMETHEUS_CODEX_DYNAMIC_TOOL_TIMEOUT_MS || 120_000) || 120_000));
    timer.unref?.();
    this.pendingDynamicToolRequests.set(requestKey, { requestId, threadId, callId, timer });
    this.captureRealtimeEvent('thread/realtime/tool/call', {
      ...params,
      threadId,
      callId,
      tool,
      requestId: requestKey,
    });
  }

  private supersedeSpeech(session: BridgeSessionState): void {
    session.syntheticFinal = undefined;
    session.delegated = undefined;
    if (session.pendingSpeech) {
      session.ambiguousStarts = 1;
      session.pendingSpeech = undefined;
    }
  }

  private captureRealtimeEvent(method: string, params: any): void {
    // v3 emits transcript notifications as well as client-managed handoff and
    // item events. Keep the bounded event tail for all of them so the browser
    // can render transcripts promptly and route action handoffs to Prometheus.
    if (method === 'turn/started') {
      const session = [...this.sessions.values()].find(s => s.threadId === params?.threadId);
      if (session?.lookupEnabled) {
        if (session.ambiguousStarts) {
          session.ambiguousStarts--;
          session.delegated = undefined;
          return;
        }
        const turn = params?.turn?.id;
        session.delegated = session.pendingSpeech && turn ? { speech: session.pendingSpeech, turn } : undefined;
        session.pendingSpeech = undefined;
      }
      return;
    }
    if (!/^thread\/realtime\//.test(method)) return;
    const threadId = String(params?.threadId || '').trim();
    if (!threadId) return;
    const event: CodexRealtimeBridgeEvent = {
      id: this.nextRealtimeEventId++,
      method,
      params,
    };
    const session = [...this.sessions.values()].find((candidate) => candidate.threadId === threadId);
    if (session) session.lastActivityAt = Date.now();
    // V3 can delegate before transcript/done, sometimes more than once.
    // Finalize only text witnessed on the user channel, never a model rewrite.
    if (session?.managed) {
      if (method === 'thread/realtime/transcript/delta' && params.role === 'user') {
        session.inputText = ((session.inputText || '') + params.delta).slice(-12000);
        this.supersedeSpeech(session);
      }
      if (params.item?.type === 'handoff_request' && session.inputText?.trim() &&
          session.inputText.trim() === params.item.input_transcript?.trim()) {
        const text = session.inputText.trim();
        this.captureRealtimeEvent('thread/realtime/transcript/done', { threadId, role: 'user', text });
        session.syntheticFinal = text;
        event.id = this.nextRealtimeEventId++;
      }
      if (params.item?.type === 'handoff_request') {
        const speech = [...session.events].reverse().find(e => e.method.endsWith('/transcript/done') && e.params.role === 'user');
        // V3 has no handoff ID on turn/started. Never guess which of two
        // outstanding handoffs started first, even if the newer one matches.
        const origin = !session.inputText && speech?.params.text?.trim() === params.item.input_transcript?.trim() ? speech?.id : undefined;
        if (session.ambiguousStarts || !origin) {
          session.ambiguousStarts = (session.ambiguousStarts || (session.pendingSpeech ? 1 : 0)) + 1;
          session.pendingSpeech = undefined;
        } else session.pendingSpeech = origin;
      }
      if (method === 'thread/realtime/transcript/done' && params.role === 'user') {
        if (session.syntheticFinal && session.syntheticFinal === params.text?.trim()) {
          session.syntheticFinal = undefined;
          return;
        }
        session.inputText = '';
        this.supersedeSpeech(session);
        event.params = { ...params, managedInput: true };
      }
    }
    const target = session?.events || this.pendingRealtimeEvents.get(threadId) || [];
    target.push(event);
    // A completed voice turn is tiny, so retaining a short bounded tail makes
    // polling resilient to a tab briefly being backgrounded without retaining
    // a conversation indefinitely in the gateway process.
    if (target.length > 256) target.splice(0, target.length - 256);
    if (!session) {
      this.pendingRealtimeEvents.set(threadId, target);
      return;
    }
    for (const waiter of [...session.eventWaiters]) {
      if (event.id <= waiter.afterId) continue;
      session.eventWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(session.events.filter((candidate) => candidate.id > waiter.afterId));
    }
  }

  private clearProcessBoundState(error: Error): void {
    this.cachedStatus = null;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    for (const waiter of this.notificationWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.notificationWaiters.clear();
    for (const session of this.sessions.values()) {
      for (const waiter of session.eventWaiters) {
        clearTimeout(waiter.timer);
        waiter.resolve([]);
      }
      session.eventWaiters.clear();
    }
    this.sessions.clear();
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    this.pendingRealtimeEvents.clear();
    for (const pending of this.pendingDynamicToolRequests.values()) clearTimeout(pending.timer);
    this.pendingDynamicToolRequests.clear();
  }

  private handleProcessEnd(error: Error): void {
    if (!this.child) return;
    this.child = null;
    this.clearProcessBoundState(error);
  }

  private write(message: any): void {
    const child = this.child;
    if (!child || child.killed || !child.stdin.writable) throw new Error('Codex app-server is not running.');
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: any, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private notify(method: string, params: any): void {
    this.write({ method, params });
  }

  private waitForNotification(
    methods: string[],
    predicate: (params: any) => boolean,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<{ method: string; params: any }> {
    return new Promise((resolve, reject) => {
      const waiter: NotificationWaiter = {
        methods: new Set(methods),
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.notificationWaiters.delete(waiter);
          reject(new Error(`Timed out waiting for Codex app-server notification: ${methods.join(' or ')}`));
        }, timeoutMs),
      };
      this.notificationWaiters.add(waiter);
    });
  }

  async status(force = false): Promise<CodexRealtimeBridgeStatus> {
    if (!force && this.cachedStatus && Date.now() - this.cachedStatus.at < STATUS_CACHE_TTL_MS) {
      return this.cachedStatus.value;
    }
    try {
      await this.ensureStarted();
      const [accountResult, voicesResult] = await Promise.all([
        this.request('account/read', { refreshToken: false }),
        this.request('thread/realtime/listVoices', {}),
      ]);
      const account = accountResult?.account;
      if (account?.type !== 'chatgpt') {
        const accountType = String(account?.type || 'none');
        throw new Error(
          accountType === 'apiKey'
            ? 'Codex is currently authenticated with an API key, not ChatGPT OAuth.'
            : 'Codex is not signed in with a ChatGPT account.',
        );
      }
      const catalog = selectCodexRealtimeVoiceCatalog(voicesResult?.voices);
      const value: CodexRealtimeBridgeStatus = {
        available: true,
        executable: this.executable,
        accountType: account.type,
        planType: String(account.planType || ''),
        runtimeVersion: this.runtimeVersion,
        voices: voicesResult?.voices,
        realtimeVersion: REALTIME_CONVERSATION_VERSION,
        voiceVersion: catalog.version,
        activeVoices: catalog.activeVoices,
        defaultVoice: catalog.defaultVoice,
        realtimeModel: this.lastRealtimeModel || this.realtimeModelAttemptOrder()[0],
        realtimeModelCandidates: codexRealtimeModelCandidates(),
      };
      this.cachedStatus = { value, at: Date.now() };
      return value;
    } catch (error: any) {
      const value: CodexRealtimeBridgeStatus = {
        available: false,
        executable: this.executable || resolveCodexExecutable(),
        runtimeVersion: this.runtimeVersion || undefined,
        error: String(error?.message || error),
      };
      this.cachedStatus = { value, at: Date.now() };
      return value;
    }
  }

  async startRealtimeSession(input: {
    sdp: string;
    prompt: string;
    voice: string;
    cwd: string;
    ownerSessionId?: string;
    tools?: any[];
  }): Promise<CodexRealtimeBridgeSession> {
    await this.ensureStarted();
    const bridgeStatus = await this.status();
    if (!bridgeStatus.available) {
      throw new Error(bridgeStatus.error || 'The Codex OAuth realtime bridge is unavailable.');
    }
    const activeVoices = Array.isArray(bridgeStatus.activeVoices)
      ? bridgeStatus.activeVoices.map((voice) => String(voice || '').trim()).filter(Boolean)
      : [];
    const requestedVoice = String(input.voice || '').trim();
    const resolvedVoice = activeVoices.includes(requestedVoice)
      ? requestedVoice
      : (String(bridgeStatus.defaultVoice || '').trim() || activeVoices[0] || 'cove');
    const voiceVersion = String(bridgeStatus.voiceVersion || 'v1');
    // A token refresh round-trips to OpenAI (~350-450 ms per connect). status()
    // already confirmed a ChatGPT account within STATUS_CACHE_TTL_MS, and the
    // app-server refreshes an expired token on demand, so only force a refresh
    // when the cached status is older than a minute.
    const statusAgeMs = this.cachedStatus ? Date.now() - this.cachedStatus.at : Infinity;
    const account = await this.request('account/read', { refreshToken: statusAgeMs > 60_000 });
    if (account?.account?.type !== 'chatgpt') {
      throw new Error('The Codex OAuth bridge requires Codex to be signed in with ChatGPT.');
    }

    // Prefer the newest Codex Live model and fall back to the previous one
    // when the upstream service rejects the model for this account/session.
    // The SDP offer has not been answered on a rejected attempt, so the same
    // offer is safe to reuse on a fresh thread.
    const candidates = this.realtimeModelAttemptOrder();
    let lastError: unknown = null;
    for (let index = 0; index < candidates.length; index += 1) {
      const model = candidates[index];
      try {
        const session = await this.startRealtimeAttempt(input, model, resolvedVoice, voiceVersion);
        this.rejectedRealtimeModels.delete(model);
        this.lastRealtimeModel = model;
        return {
          ...session,
          model,
          ...(index > 0 ? { modelFallbackFrom: candidates.slice(0, index) } : {}),
        };
      } catch (error) {
        lastError = error;
        const message = String((error as any)?.message || error || '');
        if (index < candidates.length - 1 && isCodexRealtimeModelRejection(message)) {
          this.rejectedRealtimeModels.set(model, Date.now());
          console.warn(
            `[codex-realtime-bridge] ${model} was rejected by Codex realtime (${message.slice(0, 200)}); `
            + `falling back to ${candidates[index + 1]}.`,
          );
          continue;
        }
        throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Codex realtime session failed.');
  }

  /**
   * Model order for the next connect. Models rejected recently are skipped so
   * every connect does not pay an extra upstream round-trip, but they are
   * retried after REALTIME_MODEL_RETRY_MS so a server-side rollout is picked
   * up without a restart. The final fallback is never skipped.
   */
  private realtimeModelAttemptOrder(now = Date.now()): string[] {
    const candidates = codexRealtimeModelCandidates();
    const usable = candidates.filter((model, index) => {
      if (index === candidates.length - 1) return true;
      const rejectedAt = this.rejectedRealtimeModels.get(model);
      return !rejectedAt || now - rejectedAt >= REALTIME_MODEL_RETRY_MS;
    });
    return usable.length ? usable : candidates;
  }

  private async startRealtimeAttempt(input: {
    sdp: string;
    prompt: string;
    cwd: string;
    ownerSessionId?: string;
    tools?: any[];
  }, model: string, resolvedVoice: string, voiceVersion: string): Promise<CodexRealtimeBridgeSession> {
    const managed = process.env.PROM_VOICE_CHAT_PREVIEW === '1' && input.tools?.some(t => t.name === 'send_to_prometheus_chat' || t.name === 'voice_lookup' || t.name === 'voice_enter_quiet_mode');
    const threadStart = await this.request('thread/start', {
      cwd: path.resolve(input.cwd),
      ephemeral: true,
      threadSource: 'user',
      approvalPolicy: 'never',
      sandbox: 'read-only',
      baseInstructions: input.prompt,
      dynamicTools: Array.isArray(input.tools) ? input.tools : [],
      config: {
        ...(managed ? { web_search: 'disabled' } : {}),
        features: {
          realtime_conversation: true,
          ...(managed ? { shell_tool: false, apps: false, plugins: false, multi_agent: false, image_generation: false } : {}),
        },
      },
    });
    const threadId = String(threadStart?.thread?.id || '').trim();
    if (!threadId) throw new Error('Codex app-server did not return a realtime thread ID.');

    try {
      const outcomePromise = this.waitForNotification(
        ['thread/realtime/sdp', 'thread/realtime/error'],
        (params) => String(params?.threadId || '') === threadId,
        REALTIME_START_TIMEOUT_MS,
      );
      const startedPromise = this.waitForNotification(
        ['thread/realtime/started'],
        (params) => String(params?.threadId || '') === threadId,
        REALTIME_START_TIMEOUT_MS,
      ).catch(() => null);

      await this.request('thread/realtime/start', {
        threadId,
        // Frameless Bidi v3 protocol. Voices come from the listVoices `v3`
        // catalog when the runtime exposes it (GPT-Live-1.1 voices), else `v1`.
        version: REALTIME_CONVERSATION_VERSION,
        model,
        outputModality: 'audio',
        voice: resolvedVoice,
        prompt: input.prompt,
        ...(managed ? { includeStartupContext: false, clientManagedHandoffs: true, delegationAckFiller: false, backendReasoningStatus: false } : {}),
        transport: { type: 'webrtc', sdp: input.sdp },
      }, REALTIME_START_TIMEOUT_MS);

      const outcome = await outcomePromise;
      if (outcome.method === 'thread/realtime/error') {
        throw new Error(String(outcome.params?.message || 'Codex realtime session failed.'));
      }
      const answerSdp = normalizeRealtimeSdp(outcome.params?.sdp);
      if (!answerSdp.startsWith('v=')) throw new Error('Codex realtime did not return a valid SDP answer.');

      const started = await Promise.race([
        startedPromise,
        new Promise<null>((resolve) => {
          const timer = setTimeout(() => resolve(null), 500);
          timer.unref?.();
        }),
      ]);
      const sessionId = randomUUID();
      const events = this.pendingRealtimeEvents.get(threadId) || [];
      this.pendingRealtimeEvents.delete(threadId);
      this.sessions.set(sessionId, {
        threadId,
        ownerSessionId: String(input.ownerSessionId || '').trim(),
        managed,
        lookupEnabled: !!managed && input.tools?.some(t => t.name === 'voice_lookup'),
        events,
        eventWaiters: new Set(),
        lastActivityAt: Date.now(),
      });
      this.ensureIdleSweep();
      return {
        sessionId,
        threadId,
        sdp: answerSdp,
        realtimeSessionId: String(started?.params?.realtimeSessionId || '').trim() || undefined,
        realtimeReady: !!started,
        voice: resolvedVoice,
        realtimeVersion: REALTIME_CONVERSATION_VERSION,
        voiceVersion,
      };
    } catch (error) {
      // Notifications can arrive before the browser session is materialized.
      // A failed start has no future owner for that event tail, so do not pin it
      // by threadId for the lifetime of the gateway.
      this.pendingRealtimeEvents.delete(threadId);
      throw error;
    }
  }

  async submitDynamicToolOutput(input: {
    sessionId: string;
    requestId: string;
    output: string;
    success: boolean;
    previewDataUrl?: string;
  }): Promise<boolean> {
    const session = this.sessions.get(String(input.sessionId || '').trim());
    const requestKey = String(input.requestId || '').trim();
    const pending = this.pendingDynamicToolRequests.get(requestKey);
    if (!session || !pending || pending.threadId !== session.threadId) return false;
    this.pendingDynamicToolRequests.delete(requestKey);
    clearTimeout(pending.timer);
    const contentItems: any[] = [{
      type: 'inputText',
      text: String(input.output || ''),
    }];
    const previewDataUrl = String(input.previewDataUrl || '').trim();
    if (/^data:image\//i.test(previewDataUrl)) {
      contentItems.push({ type: 'inputImage', imageUrl: previewDataUrl });
    }
    await this.ensureStarted();
    this.write({
      id: pending.requestId,
      result: {
        contentItems,
        success: input.success !== false,
      },
    });
    return true;
  }

  /**
   * Inject server-originated, speakable status text into the *existing* AVAS
   * realtime thread.  AVAS v3 intentionally does not accept the public
   * Realtime `conversation.item.create` / `response.create` protocol on the
   * browser data channel, so this is the supported route for a completed
   * Prometheus thread to speak back through the voice session that created it.
   */
  async appendRealtimeSpeech(sessionId: string, text: string): Promise<boolean> {
    const session = this.sessions.get(String(sessionId || '').trim());
    const speakable = String(text || '').replace(/\s+/g, ' ').trim();
    if (!session || !speakable) return false;
    await this.ensureStarted();
    await this.request('thread/realtime/appendSpeech', {
      threadId: session.threadId,
      text: speakable.slice(0, 8_000),
    });
    return true;
  }

  /**
   * Route a server-side event back into the active Voice Agent that owns the
   * Prometheus chat. Appending text wakes AVAS itself; it does not launch the
   * normal chat Worker for the owner session.
   */
  async appendRealtimeTextForOwner(ownerSessionId: string, text: string): Promise<boolean> {
    const owner = String(ownerSessionId || '').trim();
    const input = String(text || '').trim();
    if (!owner || !input) return false;
    const session = [...this.sessions.values()]
      .reverse()
      .find((candidate) => candidate.ownerSessionId === owner);
    if (!session) return false;
    return this.appendRealtimeTextForSession(session, input);
  }

  /**
   * Append a user turn to one specific live AVAS bridge session.  This is the
   * server-side equivalent of a public Realtime conversation-item/create, but
   * is intentionally scoped to an app-server session because AVAS v3 does not
   * accept that public protocol over its browser data channel.
   */
  async appendRealtimeText(sessionId: string, text: string): Promise<boolean> {
    const session = this.sessions.get(String(sessionId || '').trim());
    const input = String(text || '').trim();
    if (!session || !input) return false;
    return this.appendRealtimeTextForSession(session, input);
  }

  private async appendRealtimeTextForSession(session: BridgeSessionState, input: string): Promise<boolean> {
    await this.ensureStarted();
    await this.request('thread/realtime/appendText', {
      threadId: session.threadId,
      text: input.slice(0, 16_000),
      role: 'user',
    });
    return true;
  }

  /**
   * Keep an already-running AVAS session attached to the durable Prometheus
   * mobile thread that owns it. Mobile can begin Voice/Live from a temporary
   * draft and materialize or rotate the chat id without restarting WebRTC.
   */
  rebindRealtimeSessionOwner(sessionId: string, ownerSessionId: string): boolean {
    const sessionKey = String(sessionId || '').trim();
    const owner = String(ownerSessionId || '').trim();
    if (!sessionKey || !owner) return false;
    const session = this.sessions.get(sessionKey);
    if (!session) return false;
    if (session.ownerSessionId !== owner) session.lookupEnabled = false;
    session.ownerSessionId = owner;
    return true;
  }

  async stopRealtimeSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    for (const waiter of session.eventWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
    session.eventWaiters.clear();
    for (const [requestId, pending] of this.pendingDynamicToolRequests) {
      if (pending.threadId !== session.threadId) continue;
      this.pendingDynamicToolRequests.delete(requestId);
      clearTimeout(pending.timer);
      try {
        this.write({
          id: pending.requestId,
          result: {
            contentItems: [{ type: 'inputText', text: 'Realtime voice session closed before the tool completed.' }],
            success: false,
          },
        });
      } catch {}
    }
    try {
      await this.ensureStarted();
      await this.request('thread/realtime/stop', { threadId: session.threadId });
    } catch (error: any) {
      console.warn('[codex-realtime-bridge] Could not stop realtime session:', error?.message || error);
    }
    return true;
  }

  getRealtimeEvents(sessionId: string, afterId = 0): CodexRealtimeBridgeEvent[] {
    const session = this.sessions.get(String(sessionId || '').trim());
    if (!session) return [];
    session.lastActivityAt = Date.now();
    const cursor = Number.isFinite(Number(afterId)) ? Number(afterId) : 0;
    return session.events.filter((event) => event.id > cursor);
  }

  waitForRealtimeEvents(sessionId: string, afterId = 0, timeoutMs = 20_000): Promise<CodexRealtimeBridgeEvent[]> {
    const session = this.sessions.get(String(sessionId || '').trim());
    if (!session) return Promise.resolve([]);
    session.lastActivityAt = Date.now();
    const cursor = Number.isFinite(Number(afterId)) ? Number(afterId) : 0;
    const available = session.events.filter((event) => event.id > cursor);
    if (available.length) return Promise.resolve(available);
    return new Promise((resolve) => {
      const waiter: RealtimeEventWaiter = {
        afterId: cursor,
        resolve,
        timer: setTimeout(() => {
          session.eventWaiters.delete(waiter);
          resolve([]);
        }, timeoutMs),
      };
      session.eventWaiters.add(waiter);
    });
  }

  shutdown(): void {
    const child = this.child;
    this.child = null;
    this.clearProcessBoundState(new Error('Codex app-server bridge shut down.'));
    if (!child) return;
    try { child.stdin.end(); } catch {}
    try { child.kill(); } catch {}
  }
}

const bridge = new CodexAppServerBridge();

export function getCodexRealtimeBridge(): CodexAppServerBridge {
  return bridge;
}

export function shutdownCodexRealtimeBridge(): void {
  bridge.shutdown();
}
