/**
 * core/startup.ts — B4 Refactor
 *
 * All startup wiring that previously lived inside the server.listen() callback
 * in server-v2.ts. Extracted verbatim — zero logic changes.
 *
 * Called as: server.listen(PORT, HOST, () => runStartup(deps))
 *
 * Every singleton that the callback referenced is passed in via StartupDeps
 * so this module has no hidden imports from server-v2.ts.
 */

import path from 'path';
import fs from 'fs';
import { getConfig, ensureUniqueAgentDisplayNames } from '../../config/config';
import { getAgentById } from '../../config/config';
import { mainChatRoutePatch, parseMainChatRoute } from '../../config/main-chat-route.js';
import { detectGpu, logGpuStatus } from '../gpu-detector';
import { getMCPManager } from '../mcp-manager';
import { hookBus } from '../hooks';
import { loadWorkspaceHooks } from '../hook-loader';
import {
  getManagedTeam,
  listManagedTeams,
  applyTeamChange,
  rejectTeamChange,
  appendTeamChat,
  appendManagerNote,
  listTeamContextReferences,
  addTeamContextReference,
  updateTeamContextReference,
  deleteTeamContextReference,
  getTeamRunHistory,
  ensureManagedTeamManagerAgent,
  reconcileOrphanedManagerAgents,
  inspectManagedTeamRegistry,
  quarantineOrphanedTeamWorkspaces,
} from '../teams/managed-teams';
import { handleManagerConversation } from '../teams/team-manager-runner';
import { buildOpenEscalationsSection, setEscalationReviewRunner } from '../teams/team-escalation-delivery';
import { getTeamWorkspacePath, readTeamMemoryContext, initTeamWorkspaceArtifacts } from '../teams/team-workspace';
import type { BrainRunner } from '../brain/brain-runner';
import { setTeamRunAgentFn } from '../teams/team-manager-runner';
import {
  createTask,
  updateTaskStatus,
  setTaskStepRunning,
  updateTaskRuntimeProgress,
  mutatePlan,
  appendJournal,
} from '../tasks/task-store';
import { setWorkspace } from '../session';
import { recordAgentRun } from '../../scheduler';
import { broadcastWS, broadcastTeamEvent } from '../comms/broadcaster';
import { listPendingStartupNotifications, markStartupNotificationDelivered } from '../lifecycle';
import { recoverInterruptedRuntimes } from '../runtime-recovery';
import { startAuditMaterializer } from '../audit/materializer';
import { isPublicDistributionBuild } from '../../runtime/distribution.js';
import { markProviderStatus, markProviderStatusChecking, resolveProviderStatus } from '../provider-status';
import { getProvider } from '../../providers/factory';
import { startAutoSettleScheduler } from '../auto-settle';
import { skipInPreview, isPreviewMode, logPreviewModeBanner } from '../runtime/preview-mode';
import { whenRequestsQuiet } from '../runtime/startup-quiet-window';
import type { LiveRuntimeSnapshot } from '../live-runtime-registry';

function retireLegacySelfRepairStore(configDir: string): void {
  const legacy = path.join(configDir, 'pending-repairs');
  if (!fs.existsSync(legacy)) return;
  const retiredRoot = path.join(configDir, 'retired-self-repair-patches');
  fs.mkdirSync(retiredRoot, { recursive: true });
  const target = path.join(retiredRoot, `retired-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.renameSync(legacy, target);
  console.warn(`[SelfRepair] Retired legacy patch records to ${target}. They are inert and cannot be approved or applied.`);
}

const STARTUP_PROFILE = process.env.PROMETHEUS_STARTUP_PROFILE === '1';
let startupT0 = 0;
let startupLast = 0;
// Optional sink so runStartup's internal phases land in the always-on
// startup-timeline.jsonl instead of only appearing with the console profile.
let startupMarkSink: ((label: string) => void) | null = null;
export function setStartupMarkSink(sink: ((label: string) => void) | null): void {
  startupMarkSink = sink;
}
function startupMark(label: string): void {
  try { startupMarkSink?.(label); } catch {}
  if (!STARTUP_PROFILE) return;
  const now = Date.now();
  if (!startupT0) {
    startupT0 = now;
    startupLast = now;
  }
  console.error(`[startup:run] +${String(now - startupT0).padStart(5)}ms Δ${String(now - startupLast).padStart(5)}ms ${label}`);
  startupLast = now;
}

// ─── Deps contract ────────────────────────────────────────────────────────────
// All singletons that live in server-v2.ts and are needed during startup wiring.

export interface StartupDeps {
  HOST: string;
  PORT: number;
  config: any;
  skillsManager: any;
  cronScheduler: any;
  heartbeatRunner: any;
  brainRunner: BrainRunner;
  telegramChannel: any;
  handleChat: any;
  retriggerInterruptedMainChat: (runtime: any) => boolean;
  buildTools: () => any;
  runTeamAgentViaChat: any;
}

function safeReadFile(filePath: string, maxChars = 12000): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf-8').trim().slice(0, maxChars);
  } catch {
    return '';
  }
}

function buildOriginatingTranscript(workspacePath: string, sessionId?: string): string {
  const sid = String(sessionId || '').trim();
  if (!sid) return '(No originating session ID recorded.)';
  const candidates = [
    path.join(workspacePath, 'audit', 'chats', 'transcripts', `${sid}.jsonl`),
    path.join(workspacePath, 'audit', 'chats', 'sessions', `${sid}.json`),
  ];
  const transcriptPath = candidates.find(p => fs.existsSync(p));
  if (!transcriptPath) return `(No transcript file found for ${sid}.)`;
  try {
    if (transcriptPath.endsWith('.jsonl')) {
      const lines = fs.readFileSync(transcriptPath, 'utf-8').trim().split(/\r?\n/).filter(Boolean).slice(-30);
      return lines.map((line) => {
        try {
          const item = JSON.parse(line);
          return `- ${item.role || 'unknown'} (${item.timestampIso || item.timestamp || 'unknown-time'}): ${String(item.content || '').replace(/\s+/g, ' ').slice(0, 500)}`;
        } catch {
          return `- ${line.slice(0, 500)}`;
        }
      }).join('\n');
    }
    const parsed = JSON.parse(fs.readFileSync(transcriptPath, 'utf-8'));
    const messages = Array.isArray(parsed?.history) ? parsed.history : Array.isArray(parsed?.messages) ? parsed.messages : [];
    return messages.slice(-30).map((m: any) => `- ${m.role || m.from || 'unknown'}: ${String(m.content || m.message || '').replace(/\s+/g, ' ').slice(0, 500)}`).join('\n') || '(Transcript contained no messages.)';
  } catch (err: any) {
    return `(Could not read transcript ${transcriptPath}: ${err?.message || err})`;
  }
}

function buildTeamCompletionPacket(teamId: string, managerMessage: string, turns: number): string {
  // Open escalations lead the packet (empty string when none, so the block is omitted).
  const team = getManagedTeam(teamId) || listManagedTeams().find(t => t.id === teamId);
  const openEscalations = buildOpenEscalationsSection(team);
  const teamName = team?.name || teamId;
  const workspacePath = getConfig().getWorkspacePath();
  const teamWs = getTeamWorkspacePath(teamId);
  const files = fs.existsSync(teamWs)
    ? fs.readdirSync(teamWs, { withFileTypes: true })
      .filter(d => d.isFile() && !d.name.startsWith('.'))
      .map(d => {
        const p = path.join(teamWs, d.name);
        const st = fs.statSync(p);
        return `- ${d.name} (${st.size} bytes, modified ${new Date(st.mtimeMs).toISOString()})`;
      }).slice(0, 80).join('\n')
    : '(team workspace missing)';
  const recentChat = (team?.teamChat || []).slice(-30)
    .map((m: any) => `- [${m.fromName || m.from}] ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 600)}`)
    .join('\n') || '(No recent team chat.)';
  const runHistory = getTeamRunHistory(teamId, 20)
    .map((run: any) => `- ${run.agentName || run.agentId}: ${run.success ? 'success' : 'failed'} task=${run.taskId || 'n/a'} ${String(run.resultPreview || run.error || '').replace(/\s+/g, ' ').slice(0, 300)}`)
    .join('\n') || '(No run history.)';

  return [
    ...(openEscalations ? [openEscalations] : []),
    `[TEAM COMPLETION PACKET]`,
    `teamId: ${teamId}`,
    `teamName: ${teamName}`,
    `originatingSessionId: ${team?.originatingSessionId || '(none)'}`,
    `managerTurns: ${turns}`,
    ``,
    `[MANAGER COMPLETION MESSAGE]`,
    managerMessage || '(No manager completion message.)',
    ``,
    `[TEAM STATE]`,
    `currentTask: ${(team as any)?.currentTask || ''}`,
    `currentFocus: ${team?.currentFocus || ''}`,
    `purpose: ${(team as any)?.purpose || team?.mission || team?.teamContext || ''}`,
    ``,
    `[TEAM INFO AND MEMORY]`,
    readTeamMemoryContext(teamId) || '(No team memory files found.)',
    ``,
    `[RECENT TEAM CHAT]`,
    recentChat,
    ``,
    `[RUN HISTORY / SUBAGENT LOGS]`,
    runHistory,
    ``,
    `[FILES CREATED OR MODIFIED IN TEAM WORKSPACE]`,
    files,
    ``,
    `[ORIGINATING CHAT SESSION]`,
    `originatingSessionId: ${team?.originatingSessionId || '(none)'}`,
    `Relevant transcript:`,
    buildOriginatingTranscript(workspacePath, team?.originatingSessionId),
  ].join('\n');
}

function scheduleStartupProviderWarmup(): void {
  const probe = async (source: 'startup_probe' | 'periodic_probe') => {
    markProviderStatusChecking(true);
    try {
      const provider = getProvider();
      const connected = await resolveProviderStatus(() => provider.testConnection());
      broadcastWS({ type: 'provider_status', providerOnline: connected, source });
      if (source === 'startup_probe') console.log(`[ProviderStatus] Startup probe ${connected ? 'succeeded' : 'failed'}.`);
    } catch (err: any) {
      markProviderStatus(false);
      broadcastWS({ type: 'provider_status', providerOnline: false, source });
      console.warn(`[ProviderStatus] ${source} failed:`, err?.message || err);
    }
  };

  const timer = setTimeout(() => { void probe('startup_probe'); }, 750);
  if (typeof (timer as any).unref === 'function') (timer as any).unref();

  // Poll cheaply so a provider/account/config switch is noticed quickly. The
  // provider-status TTL still means the actual network probe runs at most once
  // every five minutes while the identity is unchanged.
  const refreshTimer = setInterval(() => { void probe('periodic_probe'); }, 30_000);
  if (typeof (refreshTimer as any).unref === 'function') (refreshTimer as any).unref();
}

function yieldStartup(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

// Telegram agent dispatch and team schedule_job run_now run one-off agent tasks
// through the shared chat runtime (the Reactor / node_call spawner is retired).
const runAgentTaskLazy = (params: { agentId: string; task: string; context?: string }) => {
  const { runAgentTaskOnce } = require('../routes/channels.router.js') as typeof import('../routes/channels.router');
  return runAgentTaskOnce({ ...params, source: 'agent_dispatch' });
};

const getBackgroundTaskRunner = (): typeof import('../tasks/background-task-runner')['BackgroundTaskRunner'] =>
  require('../tasks/background-task-runner').BackgroundTaskRunner;

// ─── Main startup function ────────────────────────────────────────────────────

/** Team managers whose turn died with the previous gateway; re-woken once the listener is up. */
let pendingTeamManagerRewakes: LiveRuntimeSnapshot[] = [];

/**
 * Team manager turns are event-driven, so one interrupted by a crash or restart is never
 * replayed and the team idles until its next schedule. Queue one auto-wake per team.
 */
function rewakeInterruptedTeamManagers(runtimes: LiveRuntimeSnapshot[], logPrefix: string): void {
  if (!runtimes.length) return;
  try {
    const { scheduleTeamManagerAutoWake } = require('../teams/team-manager-autowake.js') as typeof import('../teams/team-manager-autowake');
    const { buildTeamManagerRestartWakeReason } = require('../teams/team-coordinator.js') as typeof import('../teams/team-coordinator');
    let woken = 0;
    for (const runtime of runtimes) {
      const teamId = String(runtime.teamId || '').trim();
      if (teamId && scheduleTeamManagerAutoWake(teamId, buildTeamManagerRestartWakeReason(runtime))) woken++;
    }
    console.log(`${logPrefix} Re-woke ${woken}/${runtimes.length} team manager(s) interrupted by the restart.`);
  } catch (err: any) {
    console.warn(`${logPrefix} Team manager re-wake failed:`, err?.message || err);
  }
}

let gpuProbeScheduled = false;
/**
 * Detect GPU hardware once (cached for /api/system-stats). detectGpu() shells out
 * synchronously (nvidia-smi / rocminfo), so the gateway calls this from its
 * listener-ready callback and the probe runs a few seconds after the port is
 * bound, never before it. The settings route detects (and caches) on demand if
 * it is asked first.
 */
export function scheduleGpuProbeAfterListen(delayMs = 3_000): void {
  if (gpuProbeScheduled) return;
  gpuProbeScheduled = true;
  // nvidia-smi runs synchronously (~0.5s): also wait for a pause in requests.
  void whenRequestsQuiet({ minDelayMs: delayMs }).then(() => {
    try {
      logGpuStatus();
      detectGpu();
      startupMark('gpu detected after listen');
    } catch (err: any) {
      console.warn('[GPU] Deferred detection failed:', err?.message || err);
    }
  });
}

export async function runStartup(deps: StartupDeps): Promise<LiveRuntimeSnapshot[]> {
  if (isPreviewMode()) logPreviewModeBanner();
  startupMark('runStartup entered');
  const {
    HOST, PORT, config, skillsManager,
    cronScheduler, heartbeatRunner, brainRunner, telegramChannel,
    handleChat, retriggerInterruptedMainChat, buildTools, runTeamAgentViaChat,
  } = deps;
  // Install the full background executor before the first startup yield. The
  // gateway is intentionally brought up only after this function completes,
  // but keeping the wiring at the top also protects internal recovery work
  // from entering the legacy one-shot fallback with no live stream.
  try {
    const { setBackgroundAgentDeps } = require('../tasks/task-runner') as typeof import('../tasks/task-runner');
    setBackgroundAgentDeps({ handleChat, broadcastWS });
  } catch (e: any) {
    console.warn('[BackgroundAgent] Could not wire background agent deps:', e?.message || e);
  }
  startupMark('background deps wired');
  await yieldStartup();
  let deferredMainChatRecoveries: LiveRuntimeSnapshot[] = [];

  try { retireLegacySelfRepairStore(getConfig().getConfigDir()); }
  catch (err: any) { console.warn('[SelfRepair] Could not archive legacy patch records:', err?.message || err); }

  // GPU detection runs from the listener-ready path (scheduleGpuProbeAfterListen).
  startupMark('gpu detection deferred');

  // Auto-apply the designated default template so agent_model_defaults is always consistent
  // with the user's saved default, even if something cleared it between restarts.
  (function applyDefaultModelTemplate() {
    try {
      const cm2 = getConfig();
      const cfg2 = cm2.getConfig() as any;
      const defaultId: string = cfg2.default_agent_model_template || '';
      if (!defaultId) return;
      const templates: any[] = Array.isArray(cfg2.agent_model_default_templates) ? cfg2.agent_model_default_templates : [];
      const template = templates.find((t: any) => t && (t.id === defaultId || t.name === defaultId));
      if (!template?.defaults) return;
      const keys = [
        'main_chat', 'proposal_executor_high_risk', 'proposal_executor_low_risk',
        'manager', 'team_manager', 'subagent', 'team_subagent', 'background_spawn',
        'subagent_planner', 'subagent_orchestrator', 'subagent_researcher', 'subagent_analyst',
        'subagent_builder', 'subagent_operator', 'subagent_verifier',
        'switch_model_low', 'switch_model_medium', 'coordinator',
      ];

      const defaults: Record<string, string> = {};
      for (const key of keys) {
        const val = typeof template.defaults[key] === 'string' ? template.defaults[key].trim() : '';
        if (val) defaults[key] = val;
      }
      const reasoning = template.reasoning && typeof template.reasoning === 'object' ? template.reasoning : {};
      const mainRoute = parseMainChatRoute(defaults.main_chat);
      const patch: Record<string, unknown> = {
        agent_model_defaults: defaults,
        agent_model_default_reasoning: reasoning,
        active_agent_model_default_template: template.id,
        ...(mainRoute ? mainChatRoutePatch(cfg2, { ...mainRoute, reasoningEffort: String(reasoning.main_chat || '').trim() }) : {}),
      };
      // Usually already applied: skip the config rewrite (and its vault
      // secret-migration pass) that otherwise ran on every boot.
      const changed = Object.entries(patch).some(([key, value]) => JSON.stringify(value) !== JSON.stringify(cfg2[key]));
      if (changed) cm2.updateConfig(patch as any);
    } catch (err: any) {
      console.warn('[startup] Failed to apply default model template:', err?.message || err);
    }
  })();

  const liveConfig = getConfig().getConfig();
  const searchCfg = (liveConfig as any).search || {};
  // The terminal banner only needs to know whether a search key is configured.
  // resolveSecret() would decrypt each vault entry here (a ~0.4s synchronous
  // PBKDF2 per entry, before the listener binds), so check the reference only.
  // Key values are never read or logged here (HIGH-03).
  const isSearchKeyConfigured = (value: unknown): boolean => {
    const ref = typeof value === 'string' ? value.trim() : '';
    if (!ref) return false;
    if (ref.startsWith('env:')) return !!process.env[ref.slice(4)];
    return true;
  };
  const hasSearch = isSearchKeyConfigured(searchCfg.tinyfish_api_key) ? '✓ TinyFish'
    : isSearchKeyConfigured(searchCfg.tavily_api_key) ? '✓ Tavily'
      : isSearchKeyConfigured(searchCfg.google_api_key) ? '✓ Google'
        : '✗ None (configure in Settings → Search)';

  const gpuDisplay = 'Detecting GPU...';

  const activeProvider = (liveConfig as any).llm?.provider || 'ollama';
  const effectiveModel =
    (liveConfig as any).llm?.providers?.[activeProvider]?.model ||
    liveConfig.models.primary;

  // Notify the terminal UI — triggers Phase 2 (status board) + Phase 3 (menu)
  try {
    const { notifyServerReady } = require('../terminal-ui') as typeof import('../terminal-ui');
    notifyServerReady({
      host: HOST,
      port: PORT,
      model: effectiveModel,
      workspace: liveConfig.workspace.path,
      // peekSkillCount avoids forcing the ~1s synchronous skill scan before listen.
      skillsTotal: typeof (skillsManager as any).peekSkillCount === 'function'
        ? (skillsManager as any).peekSkillCount()
        : skillsManager.getAll().length,
      skillsEnabled: 0,
      searchStatus: hasSearch,
      memoryFiles: 'SOUL.md + USER.md + MEMORY.md',
      gpuInfo: gpuDisplay,
      cronJobCount: cronScheduler.getJobs().length,
    });
    startupMark('terminal notified ready');
  } catch {
    // terminal-ui not loaded (e.g. called without CLI wrapper) — fall back to plain log
    console.log(`\n╔════════════════════════════════════════════════════════════════╗`);
    console.log(`║              Prometheus Gateway              ║`);
    console.log(`╠════════════════════════════════════════════════════════════════╣`);
    console.log(`║  Web UI:    http://${HOST}:${PORT}                                    ║`);
    console.log(`║  Model:     ${liveConfig.models.primary}`);
    console.log(`╚════════════════════════════════════════════════════════════════╝\n`);
  }
  await yieldStartup();

  try {
    const { compactRuntimeStateOnStartup } = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
    const compaction = compactRuntimeStateOnStartup();
    if (compaction.ledgerRemoved > 0 || compaction.eventsRotated) {
      console.log(`[RuntimeRecovery] Compacted runtime ledger (removed ${compaction.ledgerRemoved}, kept ${compaction.ledgerKept}${compaction.eventsRotated ? ', rotated event log' : ''}).`);
    }
  } catch (err: any) {
    console.warn('[RuntimeRecovery] Ledger compaction failed:', err?.message || err);
  }

  try {
    const { launchBackgroundTaskRunner, completePlainGatewayRestartTask } = require('../tasks/task-router') as typeof import('../tasks/task-router');
    const { isRuntimeHostedByLiveHandoffHost, setHandoffRecoveryHandler } = require('../runtime/gateway-handoff-bridge') as typeof import('../runtime/gateway-handoff-bridge');
    // Isolated: a damaged operation ledger must not skip runtime recovery below.
    try {
      const { recoverOperationLedger } = require('../operation-ledger') as typeof import('../operation-ledger');
      const uncertainOperations = recoverOperationLedger();
      if (uncertainOperations.length) console.warn(`[RuntimeRecovery] ${uncertainOperations.length} external operation(s) have uncertain outcomes; held for review, verify externally before retrying.`);
    } catch (err: any) {
      console.error('[RuntimeRecovery] Operation ledger recovery failed; continuing runtime recovery. External side-effect dedupe may be unavailable until repaired:', err?.message || err);
    }
    if (!skipInPreview('runtime-recovery')) {
    const { recoverBackgroundExecutions } = require('../tasks/task-runner') as typeof import('../tasks/task-runner');
    // Snapshots were read on the libuv pool since early boot; only parse here.
    await (require('../tasks/background-execution-store') as typeof import('../tasks/background-execution-store')).awaitBackgroundExecutionPrefetch();
    // Terminal results retry delivery right after the listener binds
    // (server-v2 drainRecoveredBackgroundResults), not before it.
    recoverBackgroundExecutions({ isHostedElsewhere: isRuntimeHostedByLiveHandoffHost, deferTerminalDelivery: true });
    const recovery = recoverInterruptedRuntimes({
      launchBackgroundTaskRunner,
      completePlainGatewayRestartTask,
      retriggerInterruptedMainChat,
      // Checkpoint recovery before the listener, but do not start foreground
      // model turns until the replacement gateway is already responsive.
      // Context construction/model work can otherwise monopolize the event
      // loop while health and restart clients are still trying to connect.
      deferMainChatRetrigger: true,
      // Runtimes a draining previous gateway still owns are mirrored, not
      // recovered; they only enter this path if that gateway dies or times out.
      isHostedElsewhere: isRuntimeHostedByLiveHandoffHost,
      notify: (message) => console.log(`[RuntimeRecovery] ${message}`),
    });
    setHandoffRecoveryHandler((runtimeIds, hostPids) => {
      recoverBackgroundExecutions({
        isHostedElsewhere: isRuntimeHostedByLiveHandoffHost,
        // An empty array scopes to nothing; only a missing argument is unscoped.
        onlyOwnerPids: hostPids ? new Set(hostPids) : undefined,
      });
      const late = recoverInterruptedRuntimes({
        launchBackgroundTaskRunner,
        completePlainGatewayRestartTask,
        retriggerInterruptedMainChat,
        isHostedElsewhere: isRuntimeHostedByLiveHandoffHost,
        // Only what the previous gateway released: boot recovery and its
        // deferred drain own every other interrupted runtime.
        onlyRuntimeIds: runtimeIds ? new Set(runtimeIds) : undefined,
        notify: (message) => console.log(`[RuntimeRecovery/handoff] ${message}`),
      });
      // The listener and team deps are already up when a previous gateway releases runtimes.
      rewakeInterruptedTeamManagers(late.interruptedTeamManagerRuntimes, '[RuntimeRecovery/handoff]');
      if (late.inspected > 0) {
        console.log(`[RuntimeRecovery/handoff] Inspected ${late.inspected} runtime(s) released by a previous gateway; resumed ${late.resumedTasks.length} task(s), retriggered ${late.retriggeredChats.length} chat turn(s).`);
      }
    });
    deferredMainChatRecoveries = recovery.deferredMainChatRuntimes;
    pendingTeamManagerRewakes = recovery.interruptedTeamManagerRuntimes;
    if (recovery.inspected > 0) {
      console.log(`[RuntimeRecovery] Inspected ${recovery.inspected} interrupted runtime(s); resumed ${recovery.resumedTasks.length} task(s), retriggered ${recovery.retriggeredChats.length} chat turn(s), deferred ${deferredMainChatRecoveries.length} foreground chat retrigger(s), preserved ${recovery.interruptedChats.length - recovery.retriggeredChats.length} chat checkpoint(s), finalized ${recovery.crashRecoveredGoalSessionIds.length} crashed main-chat goal(s).`);
    }
    }
    // Main-chat goals resume only after gateway:startup has finalized ownership:
    // BOOT owns planned restart/apply boundaries, while runtime recovery owns
    // unexpected crashes. Starting either here would give two runtimes one chat.
  } catch (err: any) {
    console.warn('[RuntimeRecovery] Startup recovery failed:', err?.message || err);
  }
  startupMark('runtime recovery complete');
  await yieldStartup();

  // Auto-connect enabled MCP servers after the gateway is already responsive.
  // Network handshakes and broken credentials should not hold the startup UI hostage.
  if (!skipInPreview('mcp-servers')) {
    const mcpStartupTimer = setTimeout(() => {
      getMCPManager().startEnabledServers().catch((err: any) => console.warn('[MCP] Startup error:', err?.message));
    }, 120_000);
    if (typeof (mcpStartupTimer as any).unref === 'function') (mcpStartupTimer as any).unref();
    startupMark('mcp startup deferred');
  }

  if (!skipInPreview('cron-scheduler')) {
    cronScheduler.start();
    console.log('[CronScheduler] Tick loop started.');
    startupMark('cron started');
  }
  if (!skipInPreview('auto-settle')) {
    startAutoSettleScheduler();
    startupMark('auto-settle scheduler started');
  }
  await yieldStartup();

  // Inject full handleChat-based agent runner into team-manager-runner
  try {
    setTeamRunAgentFn(runTeamAgentViaChat);
    console.log('[Teams] Team run agent fn wired (full handleChat pipeline).');
  } catch (e: any) {
    console.warn('[Teams] Could not set team run agent fn:', e.message);
  }

  await yieldStartup();

  // CIS Phase 2: Inject analysis team deps
  try {
    const { injectAnalysisTeamDeps } = require('../../tools/deploy-analysis-team.js');
    injectAnalysisTeamDeps({
      workspacePath: config.workspace.path,
      broadcast: broadcastWS,
    });
    console.log('[AnalysisTeam] deploy_analysis_team deps injected.');
  } catch (e: any) {
    console.warn('[AnalysisTeam] Could not inject analysis team deps:', e.message);
  }

  // CIS Phase 4: Init OAuth connector registry
  try {
    const { initConnectorRegistry } = require('../../integrations/connector-registry.js') as any;
    initConnectorRegistry(getConfig().getConfigDir());
  } catch (e: any) {
    console.warn('[Connectors] Could not init connector registry:', e.message);
  }
  startupMark('connector registry initialized');
  await yieldStartup();

  // Inject team deps into Telegram channel so /teams command works
  try {
    const applyTeamChangeViaTelegram = async (teamId: string, changeId: string): Promise<{ success: boolean; error?: string }> => {
      try {
        const team = getManagedTeam(teamId);
        if (!team) return { success: false, error: 'Team not found' };
        const pending = team.pendingChanges.find(c => c.id === changeId);
        if (!pending) return { success: false, error: 'Change not found' };
        if (pending.type === 'schedule_one_off') {
          const targetAgentId = String(pending.targetSubagentId || '').trim();
          if (!targetAgentId) return { success: false, error: 'schedule_one_off requires targetSubagentId' };
          if (!team.subagentIds.includes(targetAgentId)) return { success: false, error: 'Target agent is not a member of this team' };
          const after = pending?.diff?.after;
          const runAtRaw = typeof after === 'object' && after
            ? String((after as any).runAt || (after as any).run_at || '').trim()
            : String(after || '').trim();
          const taskText = typeof after === 'object' && after
            ? String((after as any).task || (after as any).prompt || pending.description || '').trim()
            : String(pending.description || '').trim();
          if (!runAtRaw) return { success: false, error: 'schedule_one_off requires diff.after.runAt (ISO datetime)' };
          if (!taskText) return { success: false, error: 'schedule_one_off requires diff.after.task' };
          const parsed = new Date(runAtRaw);
          if (!Number.isFinite(parsed.getTime())) return { success: false, error: `Invalid runAt value: "${runAtRaw}"` };
          if (parsed.getTime() <= Date.now()) return { success: false, error: 'runAt must be in the future' };
          const job = cronScheduler.createJob({
            name: `Team one-off: ${targetAgentId}`,
            prompt: taskText,
            type: 'one-shot',
            runAt: parsed.toISOString(),
            sessionTarget: 'isolated',
            subagent_id: targetAgentId,
            assignmentTarget: 'team',
            deliverToMainChannel: false,
          } as any);
          appendTeamChat(teamId, {
            from: 'manager',
            fromName: 'Manager',
            content: `One-off run scheduled for ${targetAgentId} at ${new Date(job.runAt || parsed.toISOString()).toLocaleString()}.`,
          });
        } else {
          const targetAgentId = String(pending.targetSubagentId || '').trim();
          if (pending.type !== 'modify_context') {
            if (!targetAgentId) return { success: false, error: 'Change requires targetSubagentId' };
            if (!team.subagentIds.includes(targetAgentId)) return { success: false, error: 'Target agent is not a member of this team' };
          }
          const { applyChangeToAgent } = await import('../teams/team-manager-runner');
          const applied = await applyChangeToAgent(pending, teamId);
          if (!applied) return { success: false, error: 'Change could not be applied (invalid or unsafe)' };
        }
        const appliedChange = applyTeamChange(teamId, changeId);
        if (appliedChange) {
          const targetAgentId = String(appliedChange.targetSubagentId || '').trim();
          const targetName = targetAgentId ? (getAgentById(targetAgentId)?.name || targetAgentId) : 'team';
          appendTeamChat(teamId, {
            from: 'user',
            fromName: 'Owner (Telegram)',
            content: `Approved and applied: ${appliedChange.description} (target: ${targetName})`,
          });
          appendManagerNote(teamId, {
            type: 'decision',
            content: `Owner approved and applied change ${appliedChange.id} (${appliedChange.type}) for ${targetName}: ${appliedChange.description}`,
          });
        }
        return { success: true };
      } catch (err: any) {
        return { success: false, error: err?.message || String(err) };
      }
    };

    telegramChannel.setTeamDeps({
      getManagedTeam,
      listManagedTeams,
      handleManagerConversation,
      spawnAgent: runAgentTaskLazy,
      applyTeamChange: applyTeamChangeViaTelegram,
      rejectTeamChange: (teamId: string, changeId: string) => {
        const change = rejectTeamChange(teamId, changeId);
        if (!change) return { success: false, error: 'Change not found' };
        const targetAgentId = String(change.targetSubagentId || '').trim();
        const targetName = targetAgentId ? (getAgentById(targetAgentId)?.name || targetAgentId) : 'team';
        appendTeamChat(teamId, {
          from: 'user',
          fromName: 'Owner (Telegram)',
          content: `Rejected: ${change.description} (target: ${targetName})`,
        });
        appendManagerNote(teamId, {
          type: 'decision',
          content: `Owner rejected change ${change.id} (${change.type}) for ${targetName}: ${change.description}`,
        });
        return { success: true };
      },
      getCronJobs: () => cronScheduler.getJobs(),
      runCronJobNow: async (jobId: string) => { await cronScheduler.runJobNow(jobId, { respectActiveHours: false }); },
      updateCronJob: (jobId: string, partial: any) => cronScheduler.updateJob(jobId, partial),
      deleteCronJob: (jobId: string) => cronScheduler.deleteJob(jobId),
    });
    console.log('[Telegram] Team deps injected (/teams command active).');
  } catch (e: any) {
    console.warn('[Telegram] Could not inject team deps:', e.message);
  }

  // Wire setDispatchDeps so team-dispatch-runtime has all it needs to run agents
  try {
    const { setDispatchDeps } = require('../teams/team-dispatch-runtime.js');
    const { listWorkspaceFiles, recordFileWrite } = require('../teams/team-workspace.js');
    setDispatchDeps({
      handleChat,
      broadcastTeamEvent,
      getMCPManager,
      buildTools: () => buildTools(),
      createTask,
      updateTaskStatus,
      setTaskStepRunning,
      updateTaskRuntimeProgress,
      mutatePlan,
      appendJournal,
      setWorkspace,
      recordAgentRun,
      recordFileWrite,
      listWorkspaceFiles,
    });
    console.log('[TeamDispatch] setDispatchDeps wired — runTeamAgentViaChat ready.');
  } catch (e: any) {
    console.warn('[TeamDispatch] Could not wire dispatch deps:', e.message);
  }

  try {
    const { setTeamMemberRoomDeps } = require('../teams/team-member-room.js');
    setTeamMemberRoomDeps({
      handleChat,
      broadcastTeamEvent,
      buildTools: () => buildTools(),
    });
    console.log('[TeamMemberRoom] deps wired — persistent room turns ready.');
  } catch (e: any) {
    console.warn('[TeamMemberRoom] Could not wire room deps:', e.message);
  }

  try {
    const { setTeamManagerAutoWakeDeps } = require('../teams/team-manager-autowake.js');
    setTeamManagerAutoWakeDeps({
      handleManagerConversation,
      broadcastTeamEvent,
    });
    console.log('[TeamManagerAutoWake] deps wired — event-driven manager wakeups ready.');
  } catch (e: any) {
    console.warn('[TeamManagerAutoWake] Could not wire auto-wake deps:', e.message);
  }

  // Wire coordinator deps — main agent acts as team manager
  try {
    const { setCoordinatorDeps } = require('../teams/team-coordinator.js');
    // Shared "create task + bg_task_created broadcast + run review" block. Used by the
    // goal-complete review and by main-agent escalation review turns (team-escalation-delivery).
    const queueTeamReviewTask = (job: { sessionId: string; teamId: string; teamName: string; title: string; prompt: string; source: string; plan: Array<{ index: number; description: string; status: 'pending' }> }): void => {
      const task = createTask({ sessionId: job.sessionId, title: job.title, prompt: job.prompt, channel: 'web', plan: job.plan });
      const makeTaskBroadcast = (data: any) => {
        const payload = data && typeof data === 'object' ? { ...data } : { message: String(data ?? '') };
        if (!payload.taskId) payload.taskId = task.id;
        broadcastWS(payload);
      };
      makeTaskBroadcast({ type: 'bg_task_created', taskId: task.id, title: task.title, sessionId: job.sessionId, source: job.source, teamId: job.teamId, teamName: job.teamName });
      const BackgroundTaskRunner = getBackgroundTaskRunner();
      const runner = new BackgroundTaskRunner(task.id, handleChat, makeTaskBroadcast, telegramChannel);
      runner.start().catch((err: any) => {
        console.error(`[TeamReview] review task failed to start for ${job.teamId}:`, err?.message || err);
      });
    };
    setEscalationReviewRunner((job) => queueTeamReviewTask(job));
    setCoordinatorDeps({
      handleChat,
      broadcastTeamEvent,
      onCoordinatorDone: async ({ teamId, reason, turns, managerMessage }: { teamId: string; reason: string; turns: number; managerMessage: string }) => {
        if (reason !== 'goal_complete') return;

        const normalizedManagerMessage = String(managerMessage || '').trim();
        // One review per goal. Post-completion wakes (watch timeouts, scheduled
        // checks, member chatter) each re-emit [GOAL_COMPLETE]; the old per-message
        // in-memory dedup let every one spawn another analysis task (4 on 2026-10-07)
        // and kept the team visibly "running" after it was done.
        const { claimTeamGoalCompletionReview } = require('../teams/managed-teams.js');
        if (!claimTeamGoalCompletionReview(teamId)) {
          console.log(`[TeamCoordinator] goal_complete already reviewed for current goal of team ${teamId}; skipping`);
          return;
        }
        // The goal is done: retire the manager's still-active watches so their
        // timeouts don't wake the manager into another completion loop.
        try {
          const { getActiveInternalWatches, cancelInternalWatch } = require('../internal-watch/internal-watch-store.js');
          const { resolveWatchOwningTeamId } = require('../internal-watch/internal-watch-runner.js');
          for (const w of getActiveInternalWatches()) {
            if (resolveWatchOwningTeamId(w) === teamId) cancelInternalWatch(w.id);
          }
        } catch (err: any) {
          console.warn(`[TeamCoordinator] Could not retire team watches for ${teamId}: ${err?.message || err}`);
        }

        const team = getManagedTeam(teamId) || listManagedTeams().find(t => t.id === teamId);
        const teamName = team?.name || teamId;
        const sessionId = `cron_team_goal_complete_${teamId}_${Date.now()}`;

        const completionPacket = buildTeamCompletionPacket(teamId, normalizedManagerMessage, turns);
        const recentRuns = getTeamRunHistory(teamId, 12);
        const recentRunsBlock = recentRuns.length > 0
          ? recentRuns.slice(-12).map((run: any, idx: number) => {
            const ts = run?.timestamp ? new Date(run.timestamp).toISOString() : 'unknown-time';
            const agent = String(run?.agentName || run?.agentId || 'unknown-agent');
            const status = String(run?.status || 'unknown-status');
            const summary = String(run?.summary || run?.result || '').replace(/\s+/g, ' ').slice(0, 220);
            return `${idx + 1}. [${ts}] ${agent} — ${status}${summary ? ` — ${summary}` : ''}`;
          }).join('\n')
          : '(No recent team run history found.)';

        const prompt = [
          'You are Prometheus main agent. A managed team manager has just signaled [GOAL_COMPLETE].',
          '',
          completionPacket,
          '',
          'Review the manager claim against the originating chat session and the evidence above. Choose one outcome:',
          '1) Accept: tell the user the team completed and summarize what was done and where outputs are.',
          '2) Reject / revise: post the missing items and required next actions to the team with team_ops_wrapper(action:"post_chat", team_id, message), then re-run it with team_ops_wrapper(action:"manage", team_action:"start", team_id).',
          '3) Accept with follow-up: tell the user what completed and also send the manager back for a correction or next step the same way.',
          '',
          'Recent team run history snapshot fallback:',
          recentRunsBlock,
          '',
          'Constraints:',
          '- Keep it concise, specific, and owner-readable.',
          '- Mention uncertainties explicitly instead of guessing.',
          '- Do not verify only against the manager summary; use the originating transcript and artifacts.',
          '- End with a short "Bottom line" paragraph.',
        ].join('\n');

        queueTeamReviewTask({
          sessionId,
          teamId,
          teamName,
          title: `Team Goal Complete Analysis: ${teamName}`,
          prompt,
          source: 'team_goal_complete',
          plan: [
            { index: 0, description: 'Load team state and completion context.', status: 'pending' },
            { index: 1, description: 'Summarize recent runs and tool usage patterns.', status: 'pending' },
            { index: 2, description: 'Write concise owner-facing recommendations.', status: 'pending' },
          ],
        });
      },
    });
    console.log('[TeamCoordinator] Main-agent coordinator deps wired.');
  } catch (e: any) {
    console.warn('[TeamCoordinator] Could not wire coordinator deps:', e.message);
  }
  startupMark('team coordinator deps wired');
  await yieldStartup();

  // Intelligence pipeline jobs are managed via cron/jobs.json — not hardcoded here.

  // Team registration and its runtime artifacts must agree before scheduled
  // work can use the team. Repair missing active artifacts immediately and
  // report membership drift; never recreate registry entries from stale dirs.
  try {
    try {
      const { reconcileStaleTeamDispatches } = require('../teams/managed-teams.js');
      const { loadTask } = require('../tasks/task-store.js');
      const { _bgAgentResults } = require('../teams/team-dispatch-runtime.js');
      const lookup = (id: string) => {
        if (/^team_bg_/.test(id)) {
          const entry = _bgAgentResults?.get?.(id);
          return entry ? { status: entry.status === 'capacity_limited' ? 'failed' : entry.status } : null;
        }
        return loadTask(id);
      };
      const settle = () => {
        const n = reconcileStaleTeamDispatches(Date.now(), lookup);
        if (n > 0) console.log(`[TeamRegistry] Settled ${n} stale team dispatch record(s).`);
      };
      settle();
      setInterval(() => { try { settle(); } catch { /* best effort */ } }, 10 * 60 * 1000).unref?.();
    } catch (err: any) {
      console.warn('[TeamRegistry] Stale dispatch reconcile failed:', err?.message || err);
    }
    const orphanedManagers = reconcileOrphanedManagerAgents();
    if (orphanedManagers.length > 0) {
      console.warn(`[TeamRegistry] Detached ${orphanedManagers.length} orphaned manager record(s): ${orphanedManagers.join('; ')}`);
    }
    const teams = listManagedTeams();
    for (const team of teams) {
      try {
        ensureManagedTeamManagerAgent(team);
        initTeamWorkspaceArtifacts(team);
        for (const memberId of team.subagentIds || []) {
          if (!getAgentById(memberId)) {
            console.warn(`[TeamRegistry] Team "${team.name}" references missing member ${memberId}.`);
          }
        }
      } catch (e: any) {
        console.warn(`[TeamWorkspace] Could not repair artifacts for ${team.id}:`, e?.message || e);
      }
    }
    const renamedAfterTeamRepair = ensureUniqueAgentDisplayNames();
    if (renamedAfterTeamRepair.length > 0) {
      console.log(`[AgentRegistry] Disambiguated ${renamedAfterTeamRepair.length} duplicate label(s) after team repair.`);
    }
    const quarantinedWorkspaces = quarantineOrphanedTeamWorkspaces();
    if (quarantinedWorkspaces.length > 0) {
      console.warn(`[TeamRegistry] Quarantined ${quarantinedWorkspaces.length} unregistered workspace(s): ${quarantinedWorkspaces.join('; ')}`);
    }
    const integrityIssues = inspectManagedTeamRegistry();
    if (integrityIssues.length > 0) {
      console.warn(`[TeamRegistry] ${integrityIssues.length} diagnostic issue(s) remain after repair:`);
      for (const issue of integrityIssues.slice(0, 20)) console.warn(`  - ${issue.code}: ${issue.message}`);
    }
    console.log(`[TeamRegistry] Verified ${teams.length} registered team(s) and their manager/workspace artifacts.`);
    startupMark('team registry/workspaces verified');
  } catch (e: any) {
    console.warn('[TeamRegistry] Runtime reconciliation skipped:', e?.message || e);
    startupMark('team registry verification failed');
  }

  if (!skipInPreview('heartbeat')) {
    heartbeatRunner.start();
    startupMark('heartbeat runner started');
    console.log('[HeartbeatRunner] Started — interval:', heartbeatRunner.getConfig().intervalMinutes, 'min');
  }
  await yieldStartup();

  // Brain system — continuous self-reflection (thoughts every 6h, dream nightly)
  if (!skipInPreview('brain')) try {
    brainRunner.start();
    console.log('[BrainRunner] Brain system started.');
  } catch (brainErr: any) {
    console.warn('[BrainRunner] Could not start brain runner:', brainErr.message);
  }

  startupMark('brain runner started');
  await yieldStartup();

  const startTelegram = () => telegramChannel.start().then(() => {
    // Deliver any queued startup/hot-restart notices that target Telegram.
    try {
      const pending = listPendingStartupNotifications().filter((n) =>
        !n.delivered?.telegram && n.telegram?.enabled,
      );
      for (const item of pending) {
        const chatId = Number(item.telegram?.chatId || 0);
        const text = item.text || item.automatedSession?.history?.[0]?.content || '';
        if (!text) continue;
        if (chatId > 0 && typeof telegramChannel.sendMessage === 'function') {
          telegramChannel.sendMessage(chatId, text)
            .then(() => markStartupNotificationDelivered(item.id, 'telegram'))
            .catch((err: any) => console.warn('[Telegram] Startup notification delivery failed:', err?.message));
        } else {
          telegramChannel.sendToAllowed(text)
            .then(() => markStartupNotificationDelivered(item.id, 'telegram'))
            .catch((err: any) => console.warn('[Telegram] Startup notification broadcast failed:', err?.message));
        }
      }
    } catch (err: any) {
      console.warn('[Gateway] Could not process startup notification queue for Telegram:', err?.message);
    }

    // Check if we just restarted after a self-update
    const selfUpdateStatusFile = path.join(require('os').homedir(), '.prometheus', 'last_self_update.txt');
    if (fs.existsSync(selfUpdateStatusFile)) {
      try {
        const statusContent = fs.readFileSync(selfUpdateStatusFile, 'utf-8').trim();
        fs.unlinkSync(selfUpdateStatusFile); // consume it — only notify once
        if (statusContent.startsWith('UPDATE_SUCCESS')) {
          const lines = statusContent.split('\n');
          const timestamp = lines[1] || '';
          const msg = `✅ Prometheus self-update complete!\n\nI ran the update, rebuilt, and have restarted the gateway. I'm back online and up to date.\n\n🕐 Updated at: ${timestamp.trim()}`;
          setTimeout(() => telegramChannel.sendToAllowed(msg).catch(() => {}), 3000);
          console.log('[Gateway] Post-update Telegram notification queued.');
        } else if (statusContent.startsWith('UPDATE_FAILED')) {
          const lines = statusContent.split('\n');
          const timestamp = lines[1] || '';
          const msg = `❌ Prometheus self-update failed.\n\nThe update process encountered an error. Gateway has restarted with the previous version. Check the terminal for details.\n\n🕐 Attempted at: ${timestamp.trim()}`;
          setTimeout(() => telegramChannel.sendToAllowed(msg).catch(() => {}), 3000);
          console.log('[Gateway] Post-update failure Telegram notification queued.');
        }
      } catch (e: any) {
        console.warn('[Gateway] Could not read self-update status file:', e.message);
      }
    }
  }).catch((err: any) => console.error('[Telegram] Start failed:', err.message));
  const hasPendingTelegramRestartNotification = (() => {
    try {
      return listPendingStartupNotifications().some((n) =>
        n.source === 'hot_restart' && n.telegram?.enabled && !n.delivered?.telegram,
      );
    } catch {
      return false;
    }
  })();
  const isHotRestartBoot = process.env.PROMETHEUS_HOT_RESTART === '1';
  const shouldStartTelegramImmediately = isHotRestartBoot || hasPendingTelegramRestartNotification;
  const configuredTelegramStartDelayMs = Math.max(0, Number(process.env.PROMETHEUS_TELEGRAM_STARTUP_DELAY_MS ?? 5 * 60_000));
  // A hot replacement still starts Telegram automatically so queued restart
  // notices are eventually delivered, but keep the network handshake outside
  // the first readiness window. Telegram is durable-channel work, not a local
  // health/chat dependency; the 30s grace also prevents a slow API/DNS path
  // from competing with the next restart request.
  const hotTelegramStartDelayMs = Math.max(10_000, Number(process.env.PROMETHEUS_HOT_TELEGRAM_STARTUP_DELAY_MS || 30_000));
  const telegramStartDelayMs = isHotRestartBoot
    ? hotTelegramStartDelayMs
    : shouldStartTelegramImmediately ? 0 : configuredTelegramStartDelayMs;
  if (!skipInPreview('telegram')) {
    const telegramStartTimer = setTimeout(startTelegram, telegramStartDelayMs);
    if (typeof (telegramStartTimer as any).unref === 'function') (telegramStartTimer as any).unref();
  }
  startupMark(telegramStartDelayMs > 0 ? `telegram startup deferred ${telegramStartDelayMs}ms` : 'telegram startup scheduled immediately');
  await yieldStartup();

  const bootWorkspace = getConfig().getWorkspacePath() || (getConfig().getConfig() as any).workspace?.path || '';
  if (bootWorkspace) {
    // A provider connection check may send a real model request. A disposable
    // preview must not schedule these at boot or keep probing while unattended.
    if (!skipInPreview('provider-warmup')) scheduleStartupProviderWarmup();

    if (!skipInPreview('audit-materializer')) try {
      startAuditMaterializer({
        workspacePath: bootWorkspace,
        configDir: getConfig().getConfigDir(),
        intervalMs: 30_000,
      });
    } catch (err: any) {
      console.warn('[AuditMaterializer] Could not start:', err?.message || err);
    }

    loadWorkspaceHooks(bootWorkspace);
  }
  startupMark('runStartup complete');
  return deferredMainChatRecoveries;
}

/**
 * Starts workspace hooks and remote-access recovery only after the HTTP
 * listener is bound. These tasks can import tools, invoke provider hooks, and
 * shell out to Tailscale; none of that should delay the first health response.
 */
export function startPostReadyWorkspaceStartup(bootWorkspace?: string): void {
  // Model turns wait for the listener, like deferred main-chat recovery does.
  const teamManagerRewakes = pendingTeamManagerRewakes;
  pendingTeamManagerRewakes = [];
  rewakeInterruptedTeamManagers(teamManagerRewakes, '[RuntimeRecovery]');

  const workspacePath = bootWorkspace || getConfig().getWorkspacePath() || (getConfig().getConfig() as any).workspace?.path || '';
  if (!workspacePath) return;
  hookBus
    .fire({ type: 'gateway:startup', workspacePath })
    .catch((err: any) => console.warn('[hooks] gateway:startup error:', err?.message || err));

  // Incremental recall index (transcripts, notes, memory, ideas). Runs in
  // small time-sliced batches, independent of the memory maintenance gate.
  try { require('../memory-index/recall-index').startRecallIndex(workspacePath, 20_000); } catch (err: any) {
    console.warn('[recall-index] could not start:', err?.message || err);
  }

  // Personal Chrome relay (ws://127.0.0.1:9234). It used to start lazily on the
  // first browser tool call, so after every restart the paired extension had
  // nothing to reconnect to and "Use my Chrome" failed as "not paired".
  if (!skipInPreview('user-chrome-relay')) try { require('../user-chrome-relay').getUserChromeRelay(); } catch (err: any) {
    console.warn('[user-chrome] relay could not start:', err?.message || err);
  }

  if (!skipInPreview('tailscale-funnel')) void (async () => {
    // Re-establish Tailscale funnel if remote access was enabled before this
    // gateway session started, then keep a watchdog running so it auto-recovers
    // if Tailscale is restarted or the funnel drops unexpectedly.
    try {
      const { ensureTailscaleFunnel, startFunnelWatchdog } = await import('../routes/pairing.router');
      await ensureTailscaleFunnel({ logPrefix: '[Startup/TailscaleFunnel]' });
      startFunnelWatchdog(5 * 60_000); // re-check every 5 minutes
    } catch (err: any) {
      console.warn('[Startup/TailscaleFunnel] Could not start funnel watchdog:', err?.message || err);
    }
  })();
}
