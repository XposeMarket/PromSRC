// src/gateway/routes/goals.router.ts
// Goals, Performance, Prompt Mutations, MCP, Webhooks, Shortcuts routes
import { Router } from 'express';
import { addMessage } from '../session';
import { broadcastWS } from '../comms/broadcaster';
import { getMCPManager } from '../mcp-manager';
import { listHostedMcpCatalog } from '../hosted-mcp-catalog.js';
import { getMcpOAuthRedirectUris, startMcpOAuthFlow } from '../mcp-oauth.js';
import { resolveHookConfig, buildWebhookRouter } from '../comms/webhook-handler';
import { getAllShortcuts, saveSiteShortcut, deleteSiteShortcut } from '../site-shortcuts';
import {
  goalDecomposeTool, approveGoal, listGoals, loadGoal,
} from '../goal-decomposer';
import { analyzeRunForImprovement, applyPromptMutation } from '../scheduling/prompt-mutation';
import { hookBus } from '../hooks';
import { isModelBusy } from '../comms/broadcaster';
import { getConnectionRuntime } from '../../connections/runtime';
import { isManagedMcpToolAvailable } from '../../connections/tool-surface';
import * as path from 'path';

export const router = Router();

let _requireGatewayAuth: any;
let _cronScheduler: any;
let _telegramChannel: any;
let _handleChat: (...args: any[]) => Promise<any>;

export function initGoalsRouter(deps: {
  requireGatewayAuth: any;
  cronScheduler: any;
  telegramChannel: any;
  handleChat: (...args: any[]) => Promise<any>;
}): void {
  _requireGatewayAuth = deps.requireGatewayAuth;
  _cronScheduler = deps.cronScheduler;
  _telegramChannel = deps.telegramChannel;
  _handleChat = deps.handleChat;
}
const requireGatewayAuth = (...args: any[]) => _requireGatewayAuth?.(...args);

// ─── Goals API (Phase 3: Autonomous Goal Decomposition) ─────────────────────

router.get('/api/goals', (_req, res) => {
  try {
    res.json({ success: true, goals: listGoals() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/goals/:id', (req, res) => {
  try {
    const goal = loadGoal(req.params.id);
    if (!goal) { res.status(404).json({ success: false, error: 'Goal not found' }); return; }
    res.json({ success: true, goal });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/goals/:id/approve', requireGatewayAuth, (req, res) => {
  try {
    const result = approveGoal(
      req.params.id,
      (jobDef) => _cronScheduler.createJob(jobDef),
      req.body?.subTaskIds, // optional: approve only specific sub-tasks
    );
    if (!result) { res.status(404).json({ success: false, error: 'Goal not found' }); return; }
    broadcastWS({ type: 'goal_approved', goalId: result.goal.id, jobCount: result.createdJobs.length });
    _telegramChannel.sendToAllowed(`✅ Goal approved: "${result.goal.title}"\n${result.createdJobs.length} scheduled task(s) created.`).catch(() => {});
    res.json({ success: true, goal: result.goal, jobsCreated: result.createdJobs.length, jobIds: result.createdJobs.map(j => j.id) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/goals/:id/reject', requireGatewayAuth, (req, res) => {
  try {
    const { saveGoal } = require('../goal-decomposer');
    const goal = loadGoal(req.params.id);
    if (!goal) { res.status(404).json({ success: false, error: 'Goal not found' }); return; }
    goal.status = 'archived';
    saveGoal(goal);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Handle Telegram approve_goal broadcast from telegram-channel.ts
// (Telegram sends a broadcast signal because it can't directly access cronScheduler)
hookBus.register('gateway:approve_goal', ({ goalId, chatId }: any) => {
  try {
    const result = approveGoal(goalId, (jobDef) => _cronScheduler.createJob(jobDef));
    if (!result) {
      _telegramChannel.sendToAllowed(`❌ Goal <code>${goalId}</code> not found.`).catch(() => {});
      return;
    }
    broadcastWS({ type: 'goal_approved', goalId: result.goal.id, jobCount: result.createdJobs.length });
    _telegramChannel.sendToAllowed(`✅ Goal approved: "${result.goal.title}"\n${result.createdJobs.length} scheduled task(s) created and queued.`).catch(() => {});
  } catch (err: any) {
    _telegramChannel.sendToAllowed(`❌ Goal approval failed: ${err.message}`).catch(() => {});
  }
});

// ─── Prompt Mutation API ──────────────────────────────────────────────────────

router.get('/api/prompt-mutations/:jobId', (req, res) => {
  try {
    const { loadMutationState } = require('../scheduling/prompt-mutation');
    const state = loadMutationState(req.params.jobId);
    res.json({ success: true, state });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── MCP API ──────────────────────────────────────────────────────────────────

router.get('/api/mcp/hosted-catalog', (_req, res) => {
  try {
    const mgr = getMCPManager();
    const configs = new Set(mgr.getConfigs().map(cfg => cfg.id));
    const statuses = new Map(mgr.getStatus().map(status => [status.id, status]));
    const items = listHostedMcpCatalog().map(entry => {
      const status = statuses.get(`hosted-${entry.id}`);
      return { ...entry, installed: configs.has(`hosted-${entry.id}`), connected: status?.status === 'connected', oauthConnected: status?.oauthConnected === true };
    });
    res.json({ success: true, items });
  } catch {
    res.status(500).json({ success: false, error: 'Unable to list hosted MCP servers.' });
  }
});

router.post('/api/mcp/hosted/:id/connect', async (req, res) => {
  const entry = listHostedMcpCatalog().find(item => item.id === req.params.id && item.dcr);
  if (!entry) { res.status(404).json({ success: false, error: 'Hosted MCP server not found.' }); return; }
  if (req.body?.callback != null && req.body.callback !== 'public' && req.body.callback !== 'loopback') {
    res.status(400).json({ success: false, error: 'callback must be public or loopback.' }); return;
  }
  try {
    const available = getMcpOAuthRedirectUris();
    // Providers that reject the public callback always finish on the PC.
    const publicOk = available.length > 1 && entry.publicCallback !== false;
    const callback: 'public' | 'loopback' = publicOk ? (req.body?.callback || 'public') : 'loopback';
    if (callback === 'public' && available.length < 2) {
      res.status(400).json({ success: false, error: 'Public OAuth callback is not configured.' }); return;
    }
    const serverId = `hosted-${entry.id}`;
    const mgr = getMCPManager();
    mgr.upsertConfig({ id: serverId, name: entry.name, enabled: true, transport: entry.transport, url: entry.url, description: entry.description });
    const result = await startMcpOAuthFlow(serverId, entry.url, undefined, undefined, { openBrowser: callback !== 'public', callback });
    res.status(result.status === 'error' ? 400 : 200).json({ success: result.status !== 'error', serverId, authorizeUrl: result.authorizeUrl, callback, error: result.error });
  } catch {
    res.status(500).json({ success: false, error: 'Unable to start hosted MCP authorization.' });
  }
});

router.get('/api/mcp/servers', (_req, res) => {
  try {
    const mgr = getMCPManager();
    const configs = mgr.getConfigs();
    const status = mgr.getStatus();
    const connections = getConnectionRuntime().orchestrator.listConnections();
    const merged = configs.map(cfg => {
      const s = status.find(x => x.id === cfg.id);
      const connection = connections.find((item) => item.configuration?.mcpServerId === cfg.id
        || (item.adapterId?.startsWith('mcp-') && item.serviceId === cfg.id));
      return {
        ...cfg,
        status: s?.status || 'disconnected',
        toolCount: s?.status === 'connected'
          ? (s.toolNames || []).filter((name) => isManagedMcpToolAvailable(cfg.id, name)).length : 0,
        toolNames: s?.toolNames || [],
        error: s?.error,
        needsOAuth: s?.needsOAuth || false,
        oauthConnected: s?.oauthConnected || false,
        connectionId: connection?.id,
        contractVersion: connection?.contractVersion,
        registeredTools: connection?.registeredTools,
        availableTools: connection?.availableTools,
        exposedTools: connection?.exposedTools,
        toolMetadata: connection?.tools,
      };
    });
    res.json({ success: true, servers: merged });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/mcp/servers', (req, res) => {
  try {
    const mgr = getMCPManager();
    const cfg = req.body;
    if (cfg.id && !cfg.name && (Number.isInteger(cfg.toolTimeoutSec) || Number.isInteger(cfg.startupTimeoutSec))) {
      const current = mgr.getConfigs().find(server => server.id === cfg.id);
      if (!current) { res.status(404).json({ success: false, error: 'Unknown MCP server' }); return; }
      mgr.upsertConfig({ ...current,
        ...(Number.isInteger(cfg.toolTimeoutSec) && { toolTimeoutSec: cfg.toolTimeoutSec }),
        ...(Number.isInteger(cfg.startupTimeoutSec) && { startupTimeoutSec: cfg.startupTimeoutSec }),
      });
      res.json({ success: true });
      return;
    }
    if (!cfg.id || !cfg.name) { res.status(400).json({ success: false, error: 'id and name are required' }); return; }
    if (!cfg.id.match(/^[a-z0-9_-]+$/i)) { res.status(400).json({ success: false, error: 'id must be alphanumeric/underscore/dash only' }); return; }
    mgr.upsertConfig(cfg);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/mcp/servers/:id', (req, res) => {
  try {
    const mgr = getMCPManager();
    const deleted = mgr.deleteConfig(req.params.id);
    res.json({ success: deleted, error: deleted ? undefined : 'Server not found' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/mcp/servers/:id/connect', async (req, res) => {
  try {
    const mgr = getMCPManager();
    const result = await mgr.connect(req.params.id);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/mcp/servers/:id/refresh', async (req, res) => {
  try {
    const result = await getMCPManager().refreshTools(req.params.id);
    res.status(result.success ? 200 : 400).json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/mcp/servers/:id/disconnect', async (req, res) => {
  try {
    const mgr = getMCPManager();
    await mgr.disconnect(req.params.id);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/mcp/tools', (_req, res) => {
  try {
    const mgr = getMCPManager();
    res.json({ success: true, tools: mgr.getAllTools() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Begin the browser OAuth 2.1 flow for a remote MCP server (Robinhood-style).
// Discovers the auth server, opens the system browser, returns the authorize URL.
router.post('/api/mcp/servers/:id/oauth/start', async (req, res) => {
  try {
    const mgr = getMCPManager();
    const cfg = mgr.getConfigs().find((c) => c.id === req.params.id);
    if (!cfg) { res.status(404).json({ success: false, error: 'Server not found' }); return; }
    if (!cfg.url) { res.status(400).json({ success: false, error: 'OAuth only applies to remote (sse/http) servers' }); return; }
    const { startMcpOAuthFlow } = await import('../mcp-oauth.js');
    const hint = mgr.getOAuthHint(cfg.id)?.wwwAuthenticate;
    const scope = typeof req.body?.scope === 'string' ? req.body.scope : undefined;
    const result = await startMcpOAuthFlow(cfg.id, cfg.url, hint, scope);
    res.json({ success: result.status !== 'error', ...result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Poll OAuth flow status. On 'connected', the caller should connect the server.
router.get('/api/mcp/servers/:id/oauth/status', async (req, res) => {
  try {
    const { getMcpOAuthFlowStatus } = await import('../mcp-oauth.js');
    const status = getMcpOAuthFlowStatus(req.params.id);
    res.json({ success: true, status: status?.status || 'none', error: status?.error, authorizeUrl: status?.authorizeUrl });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Clear stored OAuth tokens/client (sign out / re-authorize).
router.post('/api/mcp/servers/:id/oauth/clear', async (req, res) => {
  try {
    const { clearMcpOAuth } = await import('../mcp-oauth.js');
    clearMcpOAuth(req.params.id);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Webhook Routes ──────────────────────────────────────────────────────────
// Mounted dynamically so the path is always read fresh from config.
// Must be registered BEFORE the SPA catch-all below.
(() => {
  const hookCfg = resolveHookConfig();
  if (!hookCfg.enabled) {
    console.log('[Webhooks] Disabled — set hooks.enabled=true in config to activate.');
    return;
  }
  const providerReady = Object.values(hookCfg.providers || {}).some((provider) =>
    provider?.enabled === true
    && Boolean(provider.secret)
    && Object.keys(provider.events || {}).length > 0
  );
  if (!hookCfg.token && !providerReady) {
    console.warn('[Webhooks] hooks.enabled=true but neither a core token nor a ready provider is configured.');
    return;
  }
  const webhookRouter = buildWebhookRouter({
    handleChat: (message, sessionId, sendSSE, pinnedMessages, abortSignal, callerContext, modelOverride, executionMode, toolFilter) =>
      _handleChat(message, sessionId, sendSSE, pinnedMessages, abortSignal, callerContext, modelOverride, executionMode, toolFilter),
    addMessage,
    getIsModelBusy: isModelBusy,
    broadcast: broadcastWS,
    deliverTelegram: (text: string) => _telegramChannel.sendToAllowed(text),
  });
  router.use(hookCfg.path, webhookRouter);
  console.log(`[Webhooks] Listening at ${hookCfg.path} (${hookCfg.token ? 'core + provider routes' : 'provider routes only'})`);
})();

// ─── Internal Agent Task endpoint (called by Agent Builder for AI-authoring nodes)
// Localhost-only unless PROMETHEUS_INTERNAL_TOKEN is set.
// NOTE: /internal/agent-task is mounted globally in server-v2.ts

// ── Site Shortcuts API ─────────────────────────────────────────────────────────
// MUST be registered BEFORE the SPA catch-all router.get('*') below.
// GET /api/shortcuts  — return all known sites + their shortcuts
router.get('/api/shortcuts', (_req: any, res: any) => {
  try {
    res.json({ success: true, shortcuts: getAllShortcuts() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// POST /api/shortcuts  — add or update a shortcut
router.post('/api/shortcuts', (req: any, res: any) => {
  const { hostname, key, action, context, preferred_for_compose, siteDescription, notes } = req.body || {};
  if (!hostname || !key || !action) {
    return res.status(400).json({ success: false, error: 'hostname, key, and action are required' });
  }
  try {
    saveSiteShortcut(
      String(hostname).trim(),
      { key: String(key).trim(), action: String(action).trim(), context: context || undefined, preferred_for_compose: !!preferred_for_compose },
      siteDescription ? String(siteDescription).trim() : undefined,
      notes ? String(notes).trim() : undefined,
    );
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// DELETE /api/shortcuts  — remove one shortcut by hostname + key
router.delete('/api/shortcuts', (req: any, res: any) => {
  const { hostname, key } = req.body || {};
  if (!hostname || !key) {
    return res.status(400).json({ success: false, error: 'hostname and key are required' });  
  }
  try {
    const deleted = deleteSiteShortcut(String(hostname).trim(), String(key).trim());
    res.json({ success: true, deleted });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
