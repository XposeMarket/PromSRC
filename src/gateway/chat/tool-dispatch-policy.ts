import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Dispatch-time tool policy for the shared turn loop (handleChat).
 *
 * A model can only *request* a tool; the runtime decides whether that request
 * is dispatched. Before this existed the provider-facing tool list was a hint:
 * an un-offered tool (desktop_screenshot with desktop_automation inactive, or
 * anything outside a subagent's allowed_tools filter) still executed, an
 * unknown name raised an approval card before failing, and truncated argument
 * JSON silently ran the tool with {}. Replay scenarios that pin this down live
 * in src/testing/replay/scenarios.ts.
 *
 * Refusal rules, in order:
 *  1. No name / a name the runtime does not know  -> unknown_tool.
 *  2. Not offered this turn and the run has an allowlist filter -> not_offered.
 *  3. Not offered this turn and it belongs to a requestable tool category that
 *     is not active -> not_offered (with the request_tool_category hint).
 *  4. Arguments that are not a JSON object -> malformed_arguments.
 * A known tool that is not on the schema surface but is still legitimately
 * dispatchable (compat aliases, direct connector tools behind an active
 * connector wrapper) is allowed and reported as a warning so it stays visible.
 */

export type ToolSurfaceEnforcementMode = 'enforce' | 'warn' | 'off';

export type ToolDispatchCode = 'unknown_tool' | 'not_offered' | 'malformed_arguments' | 'auto_loaded';

export type ToolDispatchDecision =
  | { ok: true; warning?: { code: ToolDispatchCode; message: string }; activateCategory?: string }
  | { ok: false; code: ToolDispatchCode; message: string };

export interface ToolDispatchRequest {
  name: string;
  /** Raw provider arguments: a JSON string, an object, or empty. */
  rawArguments: unknown;
  /** Tool names offered to the model for this call (the live provider surface). */
  offered: ReadonlySet<string>;
  mode: ToolSurfaceEnforcementMode;
  /** True when the run has an explicit tool allowlist (subagent allowed_tools, task filter). */
  restricted?: boolean;
  /** True when the name exists anywhere in the runtime (any category, connector, MCP, compat alias). */
  isKnownTool(name: string): boolean;
  /** Requestable category that would make the tool available, or null. */
  categoryOf(name: string): string | null;
  /** Whether that category is active for this run. */
  isCategoryActive(category: string): boolean;
  /**
   * Calling a known tool whose category is not loaded loads the category and
   * runs the call (one round instead of request_tool_category + retry). Return
   * false for categories that must stay explicit (source edits, dynamic
   * connector/MCP surfaces). Never consulted for restricted runs.
   */
  canAutoActivateCategory?(category: string): boolean;
  /** Connected-app/MCP/composite tools reachable through the tool_search bridge run without loading their category, exactly like tool_call. */
  isBridgeCatalogTool?(name: string): boolean;
  /**
   * Role restriction: returns a refusal message when this run may never call
   * the tool. Checked before the enforcement mode, so warn/off cannot relax it.
   */
  withheldReason?(name: string): string | null;
}

/**
 * Tools a background worker (background_ops spawn) does not receive: they act
 * on the user's live chat (model choice, heartbeat) or start more workers.
 * ask_prometheus_questions and request_final_action_approval stay available;
 * they are the approval gates. bg_plan_declare/bg_plan_advance stay too.
 */
export const BACKGROUND_WORKER_WITHHELD_TOOL_NAMES: readonly string[] = [
  'set_current_model',
  'switch_model',
  'update_heartbeat',
  'background_ops',
];

// Schema-hidden legacy aliases of background_ops are still dispatchable by
// name, so a worker is refused those as well.
const BACKGROUND_WORKER_WITHHELD_DISPATCH = new Set<string>([
  ...BACKGROUND_WORKER_WITHHELD_TOOL_NAMES,
  'background_spawn', 'background_follow_up', 'background_steer', 'background_status',
  'background_stop', 'background_restart',
  'background_progress', 'background_wait', 'background_join',
]);

// Sessions with a live round started by background_ops spawn or follow_up,
// with the number of live rounds per session. Filled only by task-runner's
// startBackgroundExecution, which every round passes through (first spawn,
// follow-up, steer continuation and resume after a gateway restart), so the
// identity is re-established in a fresh process before the round's first tool
// call, and released when that round settles. Process memory only: nothing a
// user configures (a webhook sessionKey, a Telegram or team session id) can add
// to it. Held on globalThis so a second copy of this module (CJS and ESM
// loaders in one process) still sees the same registry.
const WORKER_SESSIONS_KEY = Symbol.for('prometheus.backgroundSpawnWorkerRounds');
const workerRegistryHost = globalThis as typeof globalThis & { [WORKER_SESSIONS_KEY]?: Map<string, number> };
const backgroundSpawnWorkerRounds: Map<string, number> = (workerRegistryHost[WORKER_SESSIONS_KEY] ||= new Map<string, number>());

// A session name alone cannot prove who launched a tool call. Keep the direct
// spawn/follow-up link only in that execution, never in a persisted snapshot.
const workerOrigin = new AsyncLocalStorage<{ worker: string; parent: string }>();
export async function withWorkerOrigin(worker: string, parent: string | undefined, work: () => Promise<void>): Promise<void> {
  const origin = { worker, parent: parent || '' };
  try { await workerOrigin.run(origin, work); }
  finally { origin.parent = ''; }
}
export function workerParent(sessionId: string): string | undefined {
  const origin = workerOrigin.getStore();
  return origin?.worker === sessionId && isBackgroundSpawnWorkerSession(sessionId) ? origin.parent : undefined;
}


/**
 * Mark a session as a background_ops worker for one round. Returns the release
 * for that round; call it when the round settles. Registrations are counted,
 * so if two rounds of one session overlap (a new round can start while the
 * previous one is still running its cleanup), the first to settle does not
 * release the other. Calling the release more than once has no further effect.
 */
export function registerBackgroundSpawnWorkerSession(sessionId: string): () => void {
  const id = String(sessionId || '').trim();
  if (!id) return () => {};
  backgroundSpawnWorkerRounds.set(id, (backgroundSpawnWorkerRounds.get(id) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (backgroundSpawnWorkerRounds.get(id) || 0) - 1;
    if (remaining > 0) backgroundSpawnWorkerRounds.set(id, remaining);
    else backgroundSpawnWorkerRounds.delete(id);
  };
}

/**
 * A run started by background_ops spawn or follow_up: a round of this session
 * is live (registered at round start, not yet settled). The session name is not trusted on its
 * own: a webhook can be configured with any session key, including one that
 * starts with background_. executionMode is not used either: 'background_task'
 * is shared with team coordinators, webhooks and Telegram background runs, and
 * 'background_agent' with standalone subagents.
 */
export function isBackgroundSpawnWorkerSession(sessionId: unknown): boolean {
  return (backgroundSpawnWorkerRounds.get(String(sessionId || '').trim()) || 0) > 0;
}

export function backgroundWorkerWithheldReason(name: string): string | null {
  const tool = String(name || '').trim();
  if (!BACKGROUND_WORKER_WITHHELD_DISPATCH.has(tool)) return null;
  return `Tool not available to background workers: ${tool} was not run. A background worker cannot change the live model or the heartbeat, or start or manage other background agents. Finish the assignment with your other tools and say in your final reply if the main chat should do this.`;
}

/**
 * The refusal for one tool execution in a session, or null when allowed.
 * This is the enforcement point: executeTool (subagent-executor) calls it for
 * every execution, so composite steps, tool_call re-entries and nested calls
 * are covered. background_ops is refused by its own name before its action is
 * normalized, and the legacy background_* names are refused directly. The turn
 * loop's dispatch check reuses it only to refuse a direct call earlier.
 */
export function backgroundWorkerToolRefusal(name: string, sessionId: unknown): string | null {
  return isBackgroundSpawnWorkerSession(sessionId) ? backgroundWorkerWithheldReason(name) : null;
}

/**
 * Tools no agent other than main Prometheus receives: they change the user's
 * main chat model (set_current_model persists config.llm) or the heartbeat
 * (update_heartbeat defaults to agent_id "main"). Subagents, team members and
 * team managers have their own configured model and never get an explicit
 * owner request to change these. Background workers already lose them through
 * BACKGROUND_WORKER_WITHHELD_TOOL_NAMES.
 */
export const NON_MAIN_AGENT_WITHHELD_TOOL_NAMES: readonly string[] = [
  'set_current_model',
  'update_heartbeat',
];

const NON_MAIN_AGENT_WITHHELD = new Set<string>(NON_MAIN_AGENT_WITHHELD_TOOL_NAMES);
const NON_MAIN_AGENT_EXECUTION_MODES = new Set<string>(['background_agent', 'team_subagent', 'team_manager']);

/**
 * A run owned by a named agent rather than main Prometheus: a standalone
 * subagent task, a team member, a team manager, or a direct chat with a
 * subagent (subagent_chat_* sessions run in interactive mode).
 */
export function isNonMainAgentRun(executionMode: unknown, sessionId?: unknown): boolean {
  if (NON_MAIN_AGENT_EXECUTION_MODES.has(String(executionMode || '').trim())) return true;
  return /^subagent_chat_/i.test(String(sessionId || '').trim());
}

export function nonMainAgentToolRefusal(name: string, executionMode: unknown, sessionId?: unknown): string | null {
  const tool = String(name || '').trim();
  if (!NON_MAIN_AGENT_WITHHELD.has(tool) || !isNonMainAgentRun(executionMode, sessionId)) return null;
  return `Tool not available to agents: ${tool} was not run. Only main Prometheus can change the main chat model or the heartbeat. Finish your work with your other tools and tell whoever you report to if this change is needed.`;
}

/** Names whose arguments may legitimately arrive as a bare (non-JSON) string. */
const SHORTHAND_ARGUMENT_TOOLS = new Set(['request_tool_category']);

/**
 * Resolves enforce | warn | off. The relaxed modes exist only to recover from a
 * false refusal on a developer machine: in a public distribution build they are
 * ignored and enforcement stays on, so a shipped app can never run with the
 * model choosing its own tools.
 */
export function resolveToolSurfaceEnforcementMode(
  config: any,
  options: { publicBuild?: boolean; env?: NodeJS.ProcessEnv } = {},
): ToolSurfaceEnforcementMode {
  const envSource = options.env || process.env;
  const env = String(envSource.PROMETHEUS_TOOL_SURFACE_ENFORCEMENT || '').trim().toLowerCase();
  const raw = env || String(config?.runtime?.toolSurfaceEnforcement ?? config?.runtime?.tool_surface_enforcement ?? '').trim().toLowerCase();
  let mode: ToolSurfaceEnforcementMode = 'enforce';
  if (raw === 'off' || raw === 'false' || raw === '0') mode = 'off';
  else if (raw === 'warn' || raw === 'log') mode = 'warn';
  if (mode !== 'enforce' && options.publicBuild) {
    noteRelaxedModeIgnored(mode);
    return 'enforce';
  }
  if (mode !== 'enforce') noteRelaxedModeActive(mode);
  return mode;
}

let relaxedModeNoticeLogged = false;
function noteRelaxedModeActive(mode: ToolSurfaceEnforcementMode): void {
  if (relaxedModeNoticeLogged) return;
  relaxedModeNoticeLogged = true;
  console.warn(`[tool-dispatch-policy] tool surface enforcement is "${mode}" (PROMETHEUS_TOOL_SURFACE_ENFORCEMENT). Un-offered tools are not refused. Developer recovery mode only.`);
}
function noteRelaxedModeIgnored(mode: ToolSurfaceEnforcementMode): void {
  if (relaxedModeNoticeLogged) return;
  relaxedModeNoticeLogged = true;
  console.warn(`[tool-dispatch-policy] ignoring tool surface enforcement "${mode}" in a public build; enforcement stays on.`);
}

export function toolNameSetOf(toolDefs: unknown): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(toolDefs)) return names;
  for (const def of toolDefs as any[]) {
    const name = String(def?.function?.name || def?.name || '').trim();
    if (name) names.add(name);
  }
  return names;
}

/** Returns a parse problem, or null when the arguments are usable. */
export function describeArgumentProblem(name: string, rawArguments: unknown): string | null {
  if (rawArguments == null) return null;
  if (typeof rawArguments === 'object') {
    return Array.isArray(rawArguments) ? 'arguments must be a JSON object, got an array' : null;
  }
  if (typeof rawArguments !== 'string') return `arguments must be a JSON object, got ${typeof rawArguments}`;
  const trimmed = rawArguments.trim();
  if (!trimmed || trimmed === 'null' || trimmed === '{}') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err: any) {
    if (SHORTHAND_ARGUMENT_TOOLS.has(name) && !/^[{\[]/.test(trimmed)) return null;
    return `arguments were not valid JSON (${String(err?.message || 'parse error').slice(0, 120)})`;
  }
  if (parsed === null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (SHORTHAND_ARGUMENT_TOOLS.has(name) && typeof parsed === 'string') return null;
    return `arguments must be a JSON object, got ${Array.isArray(parsed) ? 'an array' : typeof parsed}`;
  }
  return null;
}

function preview(rawArguments: unknown): string {
  const text = typeof rawArguments === 'string' ? rawArguments : (() => { try { return JSON.stringify(rawArguments); } catch { return String(rawArguments); } })();
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 80)} ... ${flat.slice(-60)}` : flat;
}

export function evaluateToolDispatch(request: ToolDispatchRequest): ToolDispatchDecision {
  const name = String(request.name || '').trim();
  const withheld = name ? request.withheldReason?.(name) : null;
  if (withheld) return { ok: false, code: 'not_offered', message: withheld };
  if (request.mode === 'off') return { ok: true };

  let refusal: { code: ToolDispatchCode; message: string } | null = null;
  let warning: { code: ToolDispatchCode; message: string } | undefined;
  let activateCategory: string | undefined;

  if (!name || name === 'unknown') {
    refusal = { code: 'unknown_tool', message: 'Unknown tool: the call had no tool name. Nothing was run. Call one of the tools in your function list.' };
  } else if (!request.offered.has(name)) {
    if (!request.isKnownTool(name)) {
      refusal = {
        code: 'unknown_tool',
        message: `Unknown tool: ${name}. No tool with this name exists, so nothing was run and no approval was requested. Use a tool from your function list, or tool_search for connected-app tools.`,
      };
    } else {
      const category = request.categoryOf(name);
      if (request.restricted) {
        refusal = {
          code: 'not_offered',
          message: `Tool not available this turn: ${name} is not in your function list for this run (this agent's tools are restricted), so it was not run. Use a tool from your function list.`,
        };
      } else if (category && !request.isCategoryActive(category)) {
        if (request.isBridgeCatalogTool?.(name)) {
          warning = { code: 'auto_loaded', message: `${name} ran through the tool_search bridge without loading the "${category}" schemas.` };
        } else if (request.canAutoActivateCategory?.(category)) {
          activateCategory = category;
          warning = { code: 'auto_loaded', message: `${name}: loaded the "${category}" tool category for this call.` };
        } else {
          refusal = {
            code: 'not_offered',
            message: `Tool not available this turn: ${name} belongs to the "${category}" tool category, which is not active, so it was not run. Call request_tool_category({"category":"${category}"}) and then retry ${name}.`,
          };
        }
      } else {
        warning = { code: 'not_offered', message: `${name} is not on this turn's schema surface but is a known dispatchable tool; allowed.` };
      }
    }
  }

  if (!refusal) {
    const problem = describeArgumentProblem(name, request.rawArguments);
    if (problem) {
      refusal = {
        code: 'malformed_arguments',
        message: `Tool call rejected: ${name} ${problem}, so it was not run (running it with empty arguments would do the wrong thing). Received: ${preview(request.rawArguments)}. Re-issue the call with complete JSON arguments; if the payload is large, split it into smaller calls.`,
      };
    }
  }

  if (!refusal) {
    return {
      ok: true,
      ...(warning ? { warning } : {}),
      ...(activateCategory ? { activateCategory } : {}),
    };
  }
  if (request.mode === 'warn') return { ok: true, warning: refusal };
  return { ok: false, ...refusal };
}

/**
 * Consecutive rounds in which the runtime dispatched nothing (every call was
 * refused, loop-blocked or skipped as a duplicate) before the turn is ended.
 * Rounds whose tools ran but failed do not count: failing commands are normal
 * debugging, not a runaway.
 */
export const DEFAULT_IDLE_ROUND_LIMIT = 8;

export function resolveIdleRoundLimit(config: any): number {
  const raw = Number(process.env.PROMETHEUS_IDLE_ROUND_LIMIT || config?.runtime?.idleRoundLimit || config?.runtime?.idle_round_limit || 0);
  return Number.isFinite(raw) && raw >= 2 ? Math.floor(raw) : DEFAULT_IDLE_ROUND_LIMIT;
}
