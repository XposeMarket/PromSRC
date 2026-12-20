import fs from 'fs';
import os from 'os';
import { acpToolToNative, toolResultText } from '../native-tool-map';
import path from 'path';
import { findOnPath, resolveFromCandidates, type ResolvedCommand } from '../executable';
import { JsonRpcStdioClient } from '../jsonrpc-stdio';
import { createAcpFileTracker } from '../file-touches';
import type { ExternalAgentAdapter, ExternalAgentCapabilities, ExternalAgentVerifyResult, ExternalTurnInput, ExternalTurnResult } from '../types';

export type AcpAgentId = 'hermes' | 'cursor' | 'openclaw' | 'antigravity';
const NAMES = { hermes: 'Hermes', cursor: 'Cursor', openclaw: 'OpenClaw', antigravity: 'Antigravity' };
/** Program names generic enough to collide (`agent`, `agy`): the agent must name itself in `initialize`. */
const IDENTITY: Partial<Record<AcpAgentId, RegExp>> = { cursor: /cursor/i, antigravity: /antigravity/i };
const NO_ACCESS_TEXT = 'This Google account does not have Antigravity access. Check its Google AI plan, then try again.';
// Real cold starts measured on Windows (Nov 2026): OpenClaw ACP ~27 s to answer initialize
// (it boots a Gateway client), Hermes ~20-40 s (plugin discovery + gateway attach).
// A 10 s budget wrongly reported both as unreachable.
const ACP_STARTUP_TIMEOUT_MS = 90000;
const ACP_SESSION_TIMEOUT_MS = 60000;
const CAPS: ExternalAgentCapabilities = { resume: false, interrupt: true, approvals: true, images: false, modelList: false };
interface Options { startupTimeoutMs?: number; resolve?: () => ResolvedCommand | null; onOutgoing?: (message: any) => void }
type AcpModel = { id: string; label: string; efforts?: string[]; defaultEffort?: string };
interface AcpCatalog {
  models: AcpModel[];
  currentModel?: string;
  /** Set when the agent reports its choices as session config options. */
  modelConfigId?: string;
  effortConfigId?: string;
}

/** Choices of a select option, flat or grouped (`{ group, options: [...] }`). */
function selectValues(option: any): Array<{ value: string; name?: string }> {
  return (Array.isArray(option?.options) ? option.options : [])
    .flatMap((entry: any) => (Array.isArray(entry?.options) ? entry.options : [entry]))
    .filter((entry: any) => typeof entry?.value === 'string' && entry.value);
}

/**
 * Hermes and Antigravity report session config options: `model`, plus a `thought_level` option
 * whose levels belong to the currently selected model only.
 */
export function readAcpCatalog(state: any, useConfigOptions = true): AcpCatalog {
  const options: any[] = useConfigOptions && Array.isArray(state?.configOptions) ? state.configOptions : [];
  const modelOption = options.find((option) => option?.id === 'model' && option?.type === 'select');
  if (!modelOption) {
    const models = (state?.models?.availableModels || []).map((m: { modelId: string; name: string }) => ({ id: m.modelId, label: m.name || m.modelId }));
    return { models, currentModel: state?.models?.currentModelId };
  }
  const effortOption = options.find((option) => option?.category === 'thought_level' && option?.type === 'select');
  const efforts = selectValues(effortOption).map((entry) => entry.value);
  const currentModel = typeof modelOption.currentValue === 'string' ? modelOption.currentValue : undefined;
  const models = selectValues(modelOption).map((entry) => ({
    id: entry.value,
    // Provider-first labels hide the actual choice in compact composer badges.
    label: String(entry.name || entry.value).replace(/^(.+?) · (.+)$/, (label, provider, model) =>
      entry.value.endsWith(`:${model}`) ? `${model} · ${provider}` : label),
    ...(entry.value === currentModel && efforts.length ? {
      efforts, ...(efforts.includes(effortOption.currentValue) ? { defaultEffort: effortOption.currentValue } : {}),
    } : {}),
  }));
  return { models, currentModel, modelConfigId: 'model', ...(effortOption?.id ? { effortConfigId: String(effortOption.id) } : {}) };
}

/** Why the agent refused: not signed in, or signed in without access. Matched on text because a dead process also reports -32000. */
function accountProblem(error: any): 'signed_out' | 'no_access' | null {
  // A process that died is not an account answer, even if its last stderr line mentions sign-in.
  if (error?.processExited) return null;
  const text = `${String(error?.message || '')} ${typeof error?.data === 'string' ? error.data : JSON.stringify(error?.data ?? '')}`;
  if (/SUBSCRIPTION_REQUIRED/i.test(text)) return 'no_access';
  if (/authentication required|not (?:signed|logged) in|unauthenticated/i.test(text)) return 'signed_out';
  return null;
}

function resolveAgent(id: AcpAgentId): ResolvedCommand | null {
  const configured = process.env[`PROMETHEUS_${id.toUpperCase()}_BIN`];
  const home = os.homedir();
  // Never run an unrelated `agent` from PATH: Grok also uses that executable name.
  const candidates = id === 'cursor'
    ? [...findOnPath('cursor-agent'), path.join(home, '.local', 'bin', 'agent')]
    : id === 'antigravity'
      // Google's own install locations come first, so an unrelated `agy` earlier on PATH is never
      // launched when the real one is installed (it also covers a gateway started before the install).
      ? [...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')] : []), path.join(home, '.local', 'bin', 'agy'), ...findOnPath('agy')]
    : [...findOnPath(id), ...(id === 'hermes' ? [
        // Official Windows installer location (a gateway started before install has a stale PATH).
        ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'hermes', 'bin', 'hermes.exe')] : []),
        path.join(home, '.hermes', 'hermes-agent', 'venv', 'bin', 'hermes'),
      ] : [])];
  return resolveFromCandidates([...(configured ? [configured] : []), ...candidates]);
}

/** ACP owns execution. We advertise no host filesystem/terminal tools and never execute observed calls. */
export class AcpAdapter implements ExternalAgentAdapter {
  readonly name: string;
  readonly tile: string;
  readonly capabilities = { ...CAPS };
  private clients = new Set<JsonRpcStdioClient>();
  private catalogs = new Map<string, AcpCatalog>();
  /** Choices learned by the connection check, offered before a chat has its own session. */
  private defaultCatalog: AcpCatalog | null = null;
  constructor(readonly id: AcpAgentId, private options: Options = {}) { this.name = NAMES[id]; this.tile = this.name.slice(0, 2); }
  private resolve() { return (this.options.resolve || (() => resolveAgent(this.id)))(); }
  private isExpectedAgent(info: any) { const want = IDENTITY[this.id]; return !want || want.test(String(info?.agentInfo?.name || '')); }
  /** Google's own sign-in command; Prometheus never handles the Google credentials. */
  private loginHint(command: ResolvedCommand) {
    // Name the exact program that was checked, not whatever `agy` PATH resolves to.
    const program = /[\\/]agy(?:\.exe)?$/i.test(command.command) ? `"${command.command}"` : 'agy';
    return `Run ${program} acp --login in a terminal on this computer and sign in with Google`;
  }
  async detect() { const command = this.resolve(); return { found: !!command, ...(command ? { executable: command.source } : {}) }; }
  isRunning() { return [...this.clients].some((client) => client.alive); }
  async shutdown() { await Promise.all([...this.clients].map((client) => client.stop())); this.clients.clear(); }
  private client(command: ResolvedCommand, hooks: Partial<ConstructorParameters<typeof JsonRpcStdioClient>[0]> = {}) {
    const client = new JsonRpcStdioClient({ command: command.command, args: [...command.args, 'acp'], label: this.name, onOutgoing: this.options.onOutgoing, ...hooks });
    this.clients.add(client); return client;
  }
  private async initialize(client: JsonRpcStdioClient) {
    await client.start();
    const result = await client.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'prometheus', version: '1' } }, this.options.startupTimeoutMs ?? ACP_STARTUP_TIMEOUT_MS);
    if (result?.protocolVersion !== 1) throw new Error('Unsupported ACP protocol version.');
    this.capabilities.resume = result.agentCapabilities?.loadSession === true;
    return result;
  }
  async verify(): Promise<ExternalAgentVerifyResult> {
    const command = this.resolve();
    if (!command) return { status: 'not_installed', statusText: `${this.name} is not installed on this computer.`, capabilities: this.capabilities };
    const client = this.client(command, { onServerRequest: (request) => client.respondError(request.id, -32601, 'Unavailable during connection check.') });
    try {
      const info = await this.initialize(client);
      if (!this.isExpectedAgent(info)) return { status: 'unsupported', statusText: `This executable did not identify itself as ${this.name}.`, capabilities: this.capabilities };
      const version = info.agentInfo?.version ? { version: String(info.agentInfo.version) } : {};
      if (this.id === 'antigravity') {
        // Signing in is the step people miss, so learn it now: open one session (no prompt, so no plan usage), read its models, close it.
        // A failed check must not keep offering the previous account's choices.
        this.defaultCatalog = null;
        this.capabilities.modelList = false;
        let opened = '';
        try {
          const scratch = path.join(os.tmpdir(), 'prometheus-antigravity-check');
          fs.mkdirSync(scratch, { recursive: true });
          const session = await client.request('session/new', { cwd: scratch, mcpServers: [] }, ACP_SESSION_TIMEOUT_MS);
          if (typeof session?.sessionId === 'string') opened = session.sessionId;
          const catalog = readAcpCatalog(session);
          this.defaultCatalog = catalog;
          this.capabilities.modelList = catalog.models.length > 0;
        } catch (error) {
          const problem = accountProblem(error);
          if (problem === 'signed_out') return { status: 'signed_out', statusText: `${this.name} is installed but not signed in. ${this.loginHint(command)}, then Check again.`, ...version, capabilities: { ...this.capabilities } };
          if (problem === 'no_access') return { status: 'error', statusText: NO_ACCESS_TEXT, ...version, capabilities: { ...this.capabilities } };
          throw error;
        } finally {
          // Close the session on every path; the process itself is stopped below either way.
          if (opened && info.agentCapabilities?.sessionCapabilities?.close) {
            await client.request('session/close', { sessionId: opened }, 5000).catch(() => undefined);
          }
        }
        return { status: 'ready', statusText: `${this.name} connected and signed in.`, ...version, capabilities: { ...this.capabilities } };
      }
      return { status: 'ready', statusText: `${this.name} ACP connected. Account readiness is checked by the agent on first send.`, ...version, capabilities: { ...this.capabilities } };
    } catch (error) {
      const timedOut = error instanceof Error && error.message === 'initialize timed out.';
      const statusText = timedOut ? `${this.name} ACP timed out during initialization. Check its startup logs and try again.`
        : `Cannot connect to ${this.name} ACP. Check its own installation, sign-in${this.id === 'openclaw' ? ' and Gateway pairing' : ''}.`;
      return { status: 'error', statusText, capabilities: this.capabilities };
    }
    finally { await client.stop(); this.clients.delete(client); }
  }
  async listModels(context: { cwd: string; upstreamSessionId?: string }) {
    // ACP supplies models with session creation/load, not a global discovery call.
    // Never create abandoned sessions or reload a working session just to paint a badge.
    const known = this.catalogs.get(context.upstreamSessionId || '') || this.defaultCatalog;
    if (known) return { models: known.models, ...(known.currentModel ? { currentModel: known.currentModel } : {}) };
    return { models: [], unavailableReason: 'This agent reports model choices after its session starts. Its own configured model is used for the first message.' };
  }
  async runTurn(input: ExternalTurnInput): Promise<ExternalTurnResult> {
    let upstream = input.upstreamSessionId || '';
    let text = '';
    const interruptionPrefix = '[OpenClaw interruption] ';
    let pendingInterruption = '';
    const appendText = (chunk: string) => { text += chunk; input.emit({ type: 'text_delta', text: chunk }); };
    let acceptingUpdates = false;
    const lifetime = new AbortController();
    const command = this.resolve();
    if (!command) return { upstreamSessionId: upstream, status: 'failed', finalText: '', error: `${this.name} is not installed.` };
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    const noteFiles = createAcpFileTracker();
    const client = this.client(command, {
      cwd: input.cwd,
      onExit: () => lifetime.abort(),
      onNotification: (method, params) => {
        if (!acceptingUpdates || params?.sessionId !== upstream || method !== 'session/update') return;
        const update = params.update;
        if (!update) return;
        // Edits the agent reports as done build the end-of-turn file card.
        const touched = noteFiles(update);
        if (touched.length) input.emit({ type: 'file_change', files: touched });
        if (update.sessionUpdate === 'agent_message_chunk') {
          if (pendingInterruption) { appendText(pendingInterruption); pendingInterruption = ''; }
          if (update.content?.type !== 'text') return;
          // OpenClaw 2026.11 emits a final diagnostic chunk even when session/prompt reports end_turn.
          const chunk = update.content.text;
          if (this.id === 'openclaw' && typeof chunk === 'string' && chunk.startsWith(interruptionPrefix)) pendingInterruption = chunk;
          else appendText(chunk);
        } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
          input.emit({ type: 'reasoning_delta', text: update.content.text });
        } else if (update.sessionUpdate === 'tool_call') {
          input.emit({ type: 'item_started', itemId: String(update.toolCallId), kind: update.kind === 'execute' ? 'command' : 'other', title: String(update.title || 'Agent tool'), native: acpToolToNative(update) });
        } else if (update.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(update.status)) {
          input.emit({ type: 'item_completed', itemId: String(update.toolCallId), kind: 'other', ok: update.status === 'completed', summary: String(update.title || update.status), output: toolResultText(update.content) || toolResultText(update.rawOutput?.output ?? update.rawOutput?.stdout) });
        } else if (update.sessionUpdate === 'plan') {
          input.emit({ type: 'notice', text: (update.entries || []).map((entry: any) => `${entry.status}: ${entry.content}`).join('\n') });
        }
      },
      onServerRequest: (request) => {
        const answer = async () => {
          if (!acceptingUpdates || lifetime.signal.aborted || (request.params?.sessionId && request.params.sessionId !== upstream)) {
            client.respondError(request.id, -32000, 'No matching active turn.'); return;
          }
          const p = request.params || {};
          if (request.method === 'session/request_permission') {
            const detailText = JSON.stringify(p.toolCall?.rawInput || {});
            if (detailText.length > 24000) { client.respond(request.id, { outcome: { outcome: 'cancelled' } }); return; }
            const options = (Array.isArray(p.options) ? p.options : []).filter((o: any) => ['allow_once', 'reject_once'].includes(o.kind));
            const response = await input.requestUser({ kind: 'permissions', title: `${this.name}: ${p.toolCall?.title || 'Permission requested'}`,
              detail: { cwd: input.cwd, reason: detailText, files: (p.toolCall?.locations || []).map((location: any) => String(location.path)) },
              options: [...options.map((o: any) => ({ id: String(o.optionId), label: String(o.name), kind: o.kind === 'allow_once' ? 'allow_once' as const : 'deny' as const })), { id: '__cancel', label: 'Cancel', kind: 'cancel' }],
            }, { signal: lifetime.signal, cancelResponse: { optionId: '__cancel' } });
            const selected = !lifetime.signal.aborted && options.find((o: any) => o.optionId === response.optionId);
            client.respond(request.id, { outcome: selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' } });
          } else if (this.id === 'cursor' && request.method === 'cursor/ask_question') {
            const questions = (p.questions || []).map((q: any) => ({ id: String(q.id), prompt: String(q.prompt), options: q.options, multi: !!q.allowMultiple }));
            const response = await input.requestUser({ kind: 'question', title: String(p.title || 'Cursor has a question'), detail: { questions }, options: [{ id: 'answer', label: 'Send answer', kind: 'answer' }, { id: 'cancel', label: 'Cancel', kind: 'cancel' }] }, { signal: lifetime.signal });
            client.respond(request.id, { outcome: !lifetime.signal.aborted && response.optionId === 'answer' ? { outcome: 'answered', answers: questions.map((q: any) => ({ questionId: q.id, selectedOptionIds: response.answers?.[q.id] || [] })) } : { outcome: 'cancelled' } });
          } else if (this.id === 'cursor' && request.method === 'cursor/create_plan') {
            const response = await input.requestUser({ kind: 'plan', title: String(p.name || 'Cursor plan'), detail: { reason: String(p.plan || p.overview || '') }, options: [{ id: 'accept', label: 'Accept plan', kind: 'allow_once' }, { id: 'reject', label: 'Reject plan', kind: 'deny' }] }, { signal: lifetime.signal });
            client.respond(request.id, { outcome: { outcome: lifetime.signal.aborted ? 'cancelled' : response.optionId === 'accept' ? 'accepted' : 'rejected' } });
          } else client.respondError(request.id, -32601, 'Client capability not available. Use the agent\'s own tools.');
        };
        void answer().catch(() => client.respondError(request.id, -32603, 'The request could not be answered.'));
      },
    });
    const stop = () => {
      lifetime.abort();
      if (client.alive && upstream) { try { client.notify('session/cancel', { sessionId: upstream }); } catch { /* process exited */ } }
      stopTimer = setTimeout(() => void client.stop(), 1500);
    };
    input.signal.addEventListener('abort', stop, { once: true });
    try {
      if (input.signal.aborted) return { upstreamSessionId: upstream, status: 'interrupted', finalText: '' };
      const info = await this.initialize(client);
      if (!this.isExpectedAgent(info)) throw new Error(`Not the ${this.name} agent.`);
      if (input.signal.aborted) return { upstreamSessionId: upstream, status: 'interrupted', finalText: '' };
      input.emit({ type: 'state', phase: upstream ? 'resuming' : 'starting' });
      let modelState;
      if (upstream) {
        if (!info.agentCapabilities?.loadSession) return { upstreamSessionId: upstream, status: 'failed', finalText: '', error: `${this.name} does not support resuming this session. Start a new chat explicitly.` };
        // History emitted during load is already in Prometheus; suppress its replay.
        modelState = await client.request('session/load', { sessionId: upstream, cwd: input.cwd, mcpServers: [] }, ACP_SESSION_TIMEOUT_MS);
      } else {
        const created = await client.request('session/new', { cwd: input.cwd, mcpServers: [] }, ACP_SESSION_TIMEOUT_MS);
        if (typeof created?.sessionId !== 'string' || !created.sessionId || created.sessionId.length > 300) throw new Error('Invalid upstream session identity.');
        upstream = created.sessionId;
        modelState = created;
      }
      let catalog = readAcpCatalog(modelState, this.id === 'antigravity' || this.id === 'hermes');
      const models = catalog.models;
      this.catalogs.set(upstream, catalog);
      if (this.catalogs.size > 200) this.catalogs.delete(this.catalogs.keys().next().value!);
      this.capabilities.modelList = models.length > 0;
      input.onSessionBound?.(upstream);
      if (input.signal.aborted) return { upstreamSessionId: upstream, status: 'interrupted', finalText: '' };
      if (input.model) {
        if (!models.some((m) => m.id === input.model)) throw new Error('Model is not available in this agent session.');
        const setModel = () => client.request('session/set_model', { sessionId: upstream, modelId: input.model }, ACP_SESSION_TIMEOUT_MS);
        if (catalog.modelConfigId) {
          const changed = await client.request('session/set_config_option', { sessionId: upstream, configId: catalog.modelConfigId, value: input.model }, ACP_SESSION_TIMEOUT_MS)
            .catch((error: any) => { if (error?.code !== -32601) throw error; return setModel(); });
          // The reasoning levels on offer belong to the model that is now selected.
          const next = readAcpCatalog(changed);
          if (next.modelConfigId) { catalog = next; this.catalogs.set(upstream, next); }
        } else await setModel();
        catalog.currentModel = input.model;
      }
      // A level the selected model does not offer is left at the agent's own default.
      const effortModel = catalog.models.find((m) => m.id === (input.model || catalog.currentModel));
      if (input.effort && catalog.effortConfigId && effortModel?.efforts?.includes(input.effort)) {
        const changed = await client.request('session/set_config_option', { sessionId: upstream, configId: catalog.effortConfigId, value: input.effort }, ACP_SESSION_TIMEOUT_MS);
        const next = readAcpCatalog(changed);
        if (next.modelConfigId) { catalog = next; this.catalogs.set(upstream, next); }
      }
      acceptingUpdates = true;
      input.emit({ type: 'state', phase: 'running' });
      const result = await client.request('session/prompt', { sessionId: upstream, prompt: [{ type: 'text', text: input.text }] });
      lifetime.abort();
      const interrupted = input.signal.aborted || result?.stopReason === 'cancelled';
      if (pendingInterruption && !interrupted) {
        return { upstreamSessionId: upstream, status: 'failed', finalText: text, error: pendingInterruption.slice(interruptionPrefix.length), ...(catalog.currentModel ? { model: catalog.currentModel } : {}) };
      }
      if (pendingInterruption) appendText(pendingInterruption);
      const complete = result?.stopReason === 'end_turn';
      return { upstreamSessionId: upstream, status: interrupted ? 'interrupted' : complete ? 'completed' : 'failed', finalText: text, ...(catalog.currentModel ? { model: catalog.currentModel } : {}), ...(!interrupted && !complete ? { error: `${this.name} stopped (${String(result?.stopReason || 'unknown')}).` } : {}) };
    } catch (error: any) {
      const missing = !!input.upstreamSessionId && /(?:session.*(?:not found|does not exist)|unknown session)/i.test(String(error?.message));
      const account = this.id === 'antigravity' ? accountProblem(error) : null;
      const accountText = account === 'signed_out' ? `${this.name} is not signed in. ${this.loginHint(command)}, then send again.` : account === 'no_access' ? NO_ACCESS_TEXT : '';
      return { upstreamSessionId: upstream, status: input.signal.aborted ? 'interrupted' : 'failed', finalText: text,
        error: missing ? `${this.name} could not find the original session.` : pendingInterruption.slice(interruptionPrefix.length) || accountText || `${this.name} could not complete this turn. Check its own account, configuration and connection.`, ...(missing ? { upstreamMissing: true } : {}) };
    } finally {
      acceptingUpdates = false; lifetime.abort(); input.signal.removeEventListener('abort', stop);
      if (stopTimer) clearTimeout(stopTimer);
      await client.stop(); this.clients.delete(client);
    }
  }
}
