// src/gateway/routes/channels.router.ts
// Channels (Telegram/Discord/WhatsApp), Agents, Dispatch routes
import { Router } from 'express';
import { getConfig, getAgents, getAgentById, ensureAgentWorkspace, resolveAgentWorkspace } from '../../config/config';
import { broadcastWS, broadcastTeamEvent, resolveChannelsConfig, normalizeTelegramConfig, normalizeDiscordConfig, normalizeWhatsAppConfig } from '../comms/broadcaster';
import { listManagedTeams, getManagedTeam } from '../teams/managed-teams';
import { recordAgentRun, getAgentRunHistory, getAgentLastRun } from '../../scheduler';
import { inferAgentModelDefaultType, resolveConfiguredAgentRouting } from '../../agents/model-routing.js';
import {
  appendSubagentChatMessage,
  getSubagentChatContextState,
  getSubagentChatHistory,
  setSubagentChatContextState,
  toLiteChatMessage,
} from '../agents-runtime/subagent-chat-store';
import { addMessage, getActiveHistoryForPersistence, getSession, replaceHistory, restoreSessionContextState, setActivatedToolCategories, setWorkspace } from '../session';
import { handleTaskRecoveryMessage } from '../tasks/task-router';
import { getEvidenceBusSnapshot, listTaskSummaries, loadTask, peekTaskFilePath, type TaskRecord, type TaskSummary } from '../tasks/task-store';
import { boundedTaskLoader, countTaskCompletions, hydrateAgentChatTaskFileChanges, peekAgentChatRows, runDetailFileChanges } from '../agents-runtime/agent-chat-task-file-changes';
import { listLiveRuntimes, finishLiveRuntime, registerLiveRuntime, updateLiveRuntimeCheckpoint } from '../live-runtime-registry';
import * as fs from 'fs';
import * as path from 'path';
import { getTeamMemberAgentIds } from '../teams/managed-teams';
import { checkForTeamSuggestion } from '../teams/team-detector';
import { getTeamWorkspacePath } from '../teams/team-workspace';
import type { RuntimeVisionAttachment } from '../chat/attachment-context';
import type { SkillsManager } from '../skills-runtime/skills-manager';
import { installAgentProfilePack, isMarketplaceImportedAgent, previewAgentProfilePack } from '../marketplace/agent-profile-packs';
import { deleteAgentCompletely } from '../agents-runtime/entity-delete';
import { AGENT_PROMPT_FILENAME, readAgentPromptFile, writeAgentPromptFile } from '../../agents/agent-prompt-file.js';
import { setRuntimeActorContext } from '../runtime-actor.js';
import { resolveAgentToolFilter } from '../agents-runtime/agent-tool-policy';
import { captureRoomRuntimeProse } from '../live-runtime-registry';
import { recordRoomProse, roomProseFor } from '../chat/room-prose';
import { agentChatLiveTools } from './agent-chat-live-tools';
import { buildDurableChatTraceFromFrames } from '../durable-chat-trace';
import { buildDurableCommentaryContext } from '../context/commentary-context.js';

type DiscordChannelConfig = any;
type WhatsAppChannelConfig = any;

export const router = Router();

const getAttachmentContext = () => require('../chat/attachment-context') as typeof import('../chat/attachment-context');

let _cronScheduler: any;
let _telegramChannel: any;
let _telegramPersonaBots: any;
let _telegramTeamRoomBridge: any;
let _skillsManager: InstanceType<typeof SkillsManager> | undefined;


let _dispatchToAgent: (agentId: string, message: string, context: string | undefined, source: string) => Promise<any>;
type InteractiveTurnResult = {
  type: string;
  text: string;
  thinking?: string;
  artifacts?: any[];
  generatedImages?: any[];
  generatedVideos?: any[];
  canvasFiles?: any[];
  fileChanges?: any;
  productCarousel?: any;
  richArtifacts?: any[];
  goalCompletionReport?: any;
};

let _runInteractiveTurn: (
  message: string,
  sessionId: string,
  sendSSE: (event: string, data: any) => void,
  pinnedMessages?: Array<{ role: string; content: string }>,
  abortSignal?: { aborted: boolean; signal?: AbortSignal },
  callerContext?: string,
  reasoningOptions?: any,
  attachments?: Array<{ base64: string; mimeType: string; name: string }>,
  attachmentPreviews?: any[],
  modelOverride?: string,
  flags?: any,
  turnOrigin?: any,
) => Promise<InteractiveTurnResult>;

export function initChannelsRouter(deps: {
  cronScheduler: any;
  telegramChannel: any;
  telegramPersonaBots?: any;
  telegramTeamRoomBridge?: any;
  skillsManager?: InstanceType<typeof SkillsManager>;
  dispatchToAgent: (agentId: string, message: string, context: string | undefined, source: string) => Promise<any>;
  runInteractiveTurn: (
    message: string,
    sessionId: string,
    sendSSE: (event: string, data: any) => void,
    pinnedMessages?: Array<{ role: string; content: string }>,
    abortSignal?: { aborted: boolean; signal?: AbortSignal },
    callerContext?: string,
    reasoningOptions?: any,
    attachments?: Array<{ base64: string; mimeType: string; name: string }>,
    attachmentPreviews?: any[],
    modelOverride?: string,
    flags?: any,
    turnOrigin?: any,
  ) => Promise<InteractiveTurnResult>;
}): void {
  _cronScheduler = deps.cronScheduler;
  _telegramChannel = deps.telegramChannel;
  _telegramPersonaBots = deps.telegramPersonaBots;
  _telegramTeamRoomBridge = deps.telegramTeamRoomBridge;
  _skillsManager = deps.skillsManager;
  _dispatchToAgent = deps.dispatchToAgent;
  _runInteractiveTurn = deps.runInteractiveTurn;
}

// ─── Channels API ──────────────────────────────────────────────────────────────

async function testTelegramConfig(token: string): Promise<{ success: boolean; bot?: any; error?: string }> {
  if (!token) return { success: false, error: 'No Telegram bot token provided' };
  try {
    const resp = await fetch(`https://api.telegram.org/bot${token}/getMe`, { method: 'POST' });
    const data: any = await resp.json();
    if (!data.ok) return { success: false, error: data.description || 'Invalid token' };
    return { success: true, bot: { username: data.result.username, firstName: data.result.first_name, id: data.result.id } };
  } catch (err: any) {
    return { success: false, error: String(err?.message || err) };
  }
}

async function testDiscordConfig(dc: DiscordChannelConfig): Promise<{ success: boolean; bot?: any; error?: string }> {
  if (!dc.botToken) return { success: false, error: 'No Discord bot token provided' };
  try {
    const meResp = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bot ${dc.botToken}` },
    });
    const meData: any = await meResp.json();
    if (!meResp.ok) return { success: false, error: meData?.message || `Discord API ${meResp.status}` };

    return {
      success: true,
      bot: { username: meData.username, id: meData.id, discriminator: meData.discriminator },
    };
  } catch (err: any) {
    return { success: false, error: String(err?.message || err) };
  }
}

async function testWhatsAppConfig(wa: WhatsAppChannelConfig): Promise<{ success: boolean; account?: any; error?: string }> {
  if (!wa.accessToken) return { success: false, error: 'No WhatsApp access token provided' };
  if (!wa.phoneNumberId) return { success: false, error: 'No WhatsApp phone number ID provided' };
  try {
    const url = `https://graph.facebook.com/v20.0/${encodeURIComponent(wa.phoneNumberId)}?fields=id,display_phone_number,verified_name`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${wa.accessToken}` },
    });
    const data: any = await resp.json();
    if (!resp.ok) return { success: false, error: data?.error?.message || `WhatsApp API ${resp.status}` };
    return { success: true, account: data };
  } catch (err: any) {
    return { success: false, error: String(err?.message || err) };
  }
}

router.get('/api/channels/status', (_req, res) => {
  const runtimeTelegram = _telegramChannel.getStatus();
  const channels = resolveChannelsConfig();

  res.json({
    success: true,
    telegram: {
      ...runtimeTelegram,
      enabled: channels.telegram.enabled,
      hasToken: !!channels.telegram.botToken,
      allowedUserIds: channels.telegram.allowedUserIds,
      personaBots: _telegramPersonaBots?.getStatus ? _telegramPersonaBots.getStatus() : { enabled: false, accounts: [] },
      teamRooms: _telegramTeamRoomBridge?.getStatus ? _telegramTeamRoomBridge.getStatus() : { rooms: [] },
      completionNotifications: channels.telegram.completionNotifications,
    },
    discord: {
      enabled: channels.discord.enabled,
      hasToken: !!channels.discord.botToken,
      hasWebhook: !!channels.discord.webhookUrl,
      applicationId: channels.discord.applicationId,
      guildId: channels.discord.guildId,
      channelId: channels.discord.channelId,
      completionNotifications: channels.discord.completionNotifications,
    },
    whatsapp: {
      enabled: channels.whatsapp.enabled,
      hasAccessToken: !!channels.whatsapp.accessToken,
      phoneNumberId: channels.whatsapp.phoneNumberId,
      businessAccountId: channels.whatsapp.businessAccountId,
      verifyTokenSet: !!channels.whatsapp.verifyToken,
      webhookSecretSet: !!channels.whatsapp.webhookSecret,
      testRecipient: channels.whatsapp.testRecipient,
      completionNotifications: channels.whatsapp.completionNotifications,
    },
  });
});

router.post('/api/channels/config', async (req, res) => {
  const incoming = req.body?.channels || {};
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const existing = resolveChannelsConfig();

  const mergedTelegram = normalizeTelegramConfig({ ...existing.telegram, ...(incoming.telegram || {}) });
  const mergedDiscord = normalizeDiscordConfig({ ...existing.discord, ...(incoming.discord || {}) });
  const mergedWhatsApp = normalizeWhatsAppConfig({ ...existing.whatsapp, ...(incoming.whatsapp || {}) });

  const channels = {
    ...(current.channels || {}),
    telegram: mergedTelegram,
    discord: mergedDiscord,
    whatsapp: mergedWhatsApp,
  };

  // Keep legacy top-level telegram key in sync for backward compatibility.
  cm.updateConfig({
    channels,
    telegram: mergedTelegram,
  } as any);

  _telegramChannel.updateConfig(mergedTelegram);
  _telegramTeamRoomBridge?.updateConfig?.(mergedTelegram);
  await _telegramPersonaBots?.updateConfig?.(mergedTelegram);

  res.json({
    success: true,
    channels: {
      telegram: {
        enabled: mergedTelegram.enabled,
        hasToken: !!mergedTelegram.botToken,
        allowedUserIds: mergedTelegram.allowedUserIds,
        personas: Object.fromEntries(Object.entries(mergedTelegram.personas || {}).map(([accountId, persona]: [string, any]) => [accountId, {
          enabled: persona.enabled,
          agentId: persona.agentId,
          hasToken: !!persona.botToken,
          managedBotUserId: persona.managedBotUserId,
          botUsername: persona.botUsername,
          allowedUserIds: persona.allowedUserIds,
          groupChatIds: persona.groupChatIds,
          requireMentionInGroups: persona.requireMentionInGroups,
          streamMode: persona.streamMode,
        }])),
        teamRooms: Object.fromEntries(Object.entries(mergedTelegram.teamRooms || {}).map(([key, room]: [string, any]) => [key, {
          enabled: room.enabled,
          teamId: room.teamId,
          chatId: room.chatId,
          topicId: room.topicId,
          title: room.title,
          usePersonaIdentities: room.usePersonaIdentities,
        }])),
      },
      discord: { enabled: mergedDiscord.enabled, hasToken: !!mergedDiscord.botToken, hasWebhook: !!mergedDiscord.webhookUrl },
      whatsapp: { enabled: mergedWhatsApp.enabled, hasAccessToken: !!mergedWhatsApp.accessToken, phoneNumberId: mergedWhatsApp.phoneNumberId },
    },
  });
});

router.get('/api/channels/telegram/team-rooms/status', (_req, res) => {
  res.json({
    success: true,
    ...( _telegramTeamRoomBridge?.getStatus ? _telegramTeamRoomBridge.getStatus() : { rooms: [] } ),
  });
});

router.post('/api/channels/telegram/team-rooms/bind', async (req, res) => {
  const chatId = Number(req.body?.chatId);
  const topicId = Number(req.body?.topicId);
  const teamId = String(req.body?.teamId || '').trim();
  if (!Number.isFinite(chatId) || chatId === 0) return res.status(400).json({ success: false, error: 'chatId is required' });
  if (!teamId) return res.status(400).json({ success: false, error: 'teamId is required' });
  if (!getManagedTeam(teamId)) return res.status(404).json({ success: false, error: `Team "${teamId}" was not found` });

  const cm = getConfig();
  const current = cm.getConfig() as any;
  const existing = resolveChannelsConfig();
  const key = Number.isFinite(topicId) && topicId > 0 ? `${chatId}:topic:${topicId}` : String(chatId);
  const mergedTelegram = normalizeTelegramConfig({
    ...existing.telegram,
    teamRooms: {
      ...(existing.telegram.teamRooms || {}),
      [key]: {
        enabled: req.body?.enabled !== false,
        teamId,
        chatId,
        topicId: Number.isFinite(topicId) && topicId > 0 ? topicId : undefined,
        title: String(req.body?.title || '').trim() || undefined,
        usePersonaIdentities: req.body?.usePersonaIdentities !== false,
      },
    },
  });
  cm.updateConfig({
    channels: {
      ...(current.channels || {}),
      telegram: mergedTelegram,
      discord: existing.discord,
      whatsapp: existing.whatsapp,
    },
    telegram: mergedTelegram,
  } as any);
  _telegramChannel.updateConfig(mergedTelegram);
  _telegramTeamRoomBridge?.updateConfig?.(mergedTelegram);
  await _telegramPersonaBots?.updateConfig?.(mergedTelegram);
  res.json({ success: true, room: mergedTelegram.teamRooms[key], status: _telegramTeamRoomBridge?.getStatus?.() || null });
});

router.get('/api/channels/telegram/personas/status', (_req, res) => {
  res.json({
    success: true,
    ...( _telegramPersonaBots?.getStatus ? _telegramPersonaBots.getStatus() : { enabled: false, accounts: [] } ),
  });
});

router.post('/api/channels/telegram/personas/:accountId/test', async (req, res) => {
  const accountId = String(req.params.accountId || '').trim();
  try {
    if (!_telegramPersonaBots?.testAccount) {
      res.status(503).json({ success: false, error: 'Telegram persona bot manager is not initialized' });
      return;
    }
    const result = await _telegramPersonaBots.testAccount(accountId, req.body || undefined);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

function sanitizeTelegramBotUsernamePart(value: string): string {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
}

function buildSuggestedBotUsername(prefix: string, accountId: string): string {
  const cleanPrefix = sanitizeTelegramBotUsernamePart(prefix || 'prometheus') || 'prometheus';
  const cleanAccount = sanitizeTelegramBotUsernamePart(accountId) || 'agent';
  const suffix = 'bot';
  const baseMax = 32 - suffix.length;
  const base = `${cleanPrefix}_${cleanAccount}`.slice(0, baseMax).replace(/_+$/g, '') || 'prometheus_agent';
  return `${base}${suffix}`;
}

function buildTelegramPersonaSetupPlan(opts?: { managerBotUsername?: string; prefix?: string; scope?: string }) {
  const channels = resolveChannelsConfig();
  const teams = listManagedTeams();
  const teamAgentIds = new Set<string>();
  for (const team of teams) {
    for (const agentId of Array.isArray(team.subagentIds) ? team.subagentIds : []) {
      const clean = _sanitizeAgentId(agentId);
      if (clean) teamAgentIds.add(clean);
    }
  }

  const scope = String(opts?.scope || 'teams').toLowerCase();
  const candidates = scope === 'all'
    ? getAgents().filter((agent: any) => agent?.id && agent.id !== 'main').map((agent: any) => _sanitizeAgentId(agent.id))
    : Array.from(teamAgentIds);
  const managerStatus = _telegramChannel?.getStatus ? _telegramChannel.getStatus() : {};
  const managerBotUsername = String(opts?.managerBotUsername || managerStatus?.username || '').replace(/^@/, '').trim();
  const prefix = String(opts?.prefix || 'prometheus').trim() || 'prometheus';

  const agents = candidates
    .map((agentId) => {
      const agent = getAgentById(agentId);
      if (!agent) return null;
      const existing = channels.telegram.personas?.[agentId];
      const suggestedUsername = existing?.botUsername || buildSuggestedBotUsername(prefix, agentId);
      const suggestedName = String((agent as any)?.name || agentId).slice(0, 64);
      const createUrl = managerBotUsername
        ? `https://t.me/newbot/${encodeURIComponent(managerBotUsername)}/${encodeURIComponent(suggestedUsername)}?name=${encodeURIComponent(suggestedName)}`
        : null;
      const teamNames = teams
        .filter((team) => Array.isArray(team.subagentIds) && team.subagentIds.includes(agentId))
        .map((team) => team.name || team.id);
      return {
        accountId: agentId,
        agentId,
        agentName: (agent as any)?.name || agentId,
        teams: teamNames,
        configured: !!existing,
        hasToken: !!existing?.botToken || !!existing?.managedBotUserId,
        managedBotUserId: existing?.managedBotUserId,
        botUsername: existing?.botUsername || null,
        suggestedUsername,
        suggestedName,
        createUrl,
      };
    })
    .filter(Boolean);

  return {
    managerBotUsername: managerBotUsername || null,
    managerHasToken: !!channels.telegram.botToken,
    managerCanGenerateLinks: !!managerBotUsername,
    teams: teams.map((team) => ({
      id: team.id,
      name: team.name,
      subagentIds: Array.isArray(team.subagentIds) ? team.subagentIds : [],
    })),
    agents,
    nextSteps: [
      'Enable Bot Management Mode for the manager bot in BotFather.',
      'Save/apply this plan so Prometheus seeds persona entries for each team agent.',
      'Open each createUrl in Telegram and approve creating the managed bot.',
      'Copy each created bot user_id into the bind endpoint or config as managedBotUserId.',
      'Add all created bots to the same group, run /whereami, and put the group chatId in groupChatIds.',
    ],
  };
}

router.get('/api/channels/telegram/personas/setup-plan', (req, res) => {
  res.json({
    success: true,
    plan: buildTelegramPersonaSetupPlan({
      managerBotUsername: String(req.query.managerBotUsername || ''),
      prefix: String(req.query.prefix || ''),
      scope: String(req.query.scope || 'teams'),
    }),
  });
});

router.post('/api/channels/telegram/personas/setup-plan/apply', async (req, res) => {
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const existing = resolveChannelsConfig();
  const plan = buildTelegramPersonaSetupPlan({
    managerBotUsername: String(req.body?.managerBotUsername || ''),
    prefix: String(req.body?.prefix || ''),
    scope: String(req.body?.scope || 'teams'),
  });
  const groupChatIds = Array.isArray(req.body?.groupChatIds)
    ? req.body.groupChatIds.map(Number).filter((n: number) => Number.isFinite(n) && n !== 0)
    : [];
  const personas: Record<string, any> = { ...(existing.telegram.personas || {}) };
  for (const agentPlan of plan.agents as any[]) {
    const accountId = String(agentPlan.accountId || '').trim();
    if (!accountId) continue;
    const currentPersona = personas[accountId] || {};
    personas[accountId] = {
      ...currentPersona,
      enabled: currentPersona.enabled !== false,
      agentId: agentPlan.agentId,
      botToken: currentPersona.botToken || '',
      managedBotUserId: currentPersona.managedBotUserId,
      botUsername: currentPersona.botUsername || agentPlan.suggestedUsername,
      allowedUserIds: Array.isArray(currentPersona.allowedUserIds) && currentPersona.allowedUserIds.length > 0
        ? currentPersona.allowedUserIds
        : [],
      groupChatIds: Array.isArray(currentPersona.groupChatIds) && currentPersona.groupChatIds.length > 0
        ? currentPersona.groupChatIds
        : groupChatIds,
      requireMentionInGroups: currentPersona.requireMentionInGroups !== false,
      streamMode: currentPersona.streamMode === 'partial' ? 'partial' : 'full',
    };
  }

  const mergedTelegram = normalizeTelegramConfig({
    ...existing.telegram,
    personas,
  });
  cm.updateConfig({
    channels: {
      ...(current.channels || {}),
      telegram: mergedTelegram,
      discord: existing.discord,
      whatsapp: existing.whatsapp,
    },
    telegram: mergedTelegram,
  } as any);
  _telegramChannel.updateConfig(mergedTelegram);
  _telegramTeamRoomBridge?.updateConfig?.(mergedTelegram);
  await _telegramPersonaBots?.updateConfig?.(mergedTelegram);

  res.json({
    success: true,
    plan: buildTelegramPersonaSetupPlan({
      managerBotUsername: plan.managerBotUsername || '',
      prefix: String(req.body?.prefix || ''),
      scope: String(req.body?.scope || 'teams'),
    }),
  });
});

router.post('/api/channels/telegram/personas/:accountId/bind-managed-bot', async (req, res) => {
  const accountId = _sanitizeAgentId(req.params.accountId);
  const userId = Number(req.body?.managedBotUserId || req.body?.userId || req.body?.botId);
  if (!accountId) return res.status(400).json({ success: false, error: 'accountId is required' });
  if (!Number.isFinite(userId) || userId <= 0) return res.status(400).json({ success: false, error: 'managedBotUserId is required' });

  const cm = getConfig();
  const current = cm.getConfig() as any;
  const existing = resolveChannelsConfig();
  const currentPersona = existing.telegram.personas?.[accountId];
  if (!currentPersona) return res.status(404).json({ success: false, error: `Persona "${accountId}" is not configured. Apply a setup plan first.` });

  const personas = {
    ...(existing.telegram.personas || {}),
    [accountId]: {
      ...currentPersona,
      managedBotUserId: userId,
      botUsername: String(req.body?.botUsername || currentPersona.botUsername || '').replace(/^@/, '').trim() || currentPersona.botUsername,
    },
  };
  const mergedTelegram = normalizeTelegramConfig({
    ...existing.telegram,
    personas,
  });
  cm.updateConfig({
    channels: {
      ...(current.channels || {}),
      telegram: mergedTelegram,
      discord: existing.discord,
      whatsapp: existing.whatsapp,
    },
    telegram: mergedTelegram,
  } as any);
  _telegramChannel.updateConfig(mergedTelegram);
  _telegramTeamRoomBridge?.updateConfig?.(mergedTelegram);
  await _telegramPersonaBots?.updateConfig?.(mergedTelegram);

  res.json({ success: true, accountId, managedBotUserId: userId, status: _telegramPersonaBots?.getStatus?.() || null });
});

router.post('/api/channels/test/:channel', async (req, res) => {
  const channel = String(req.params.channel || '').toLowerCase();
  const channels = resolveChannelsConfig();

  if (channel === 'telegram') {
    const token = String(req.body?.botToken || channels.telegram.botToken || '');
    const result = await testTelegramConfig(token);
    res.json(result);
    return;
  }

  if (channel === 'discord') {
    const dc = normalizeDiscordConfig({ ...channels.discord, ...(req.body || {}) });
    const result = await testDiscordConfig(dc);
    res.json(result);
    return;
  }

  if (channel === 'whatsapp') {
    const wa = normalizeWhatsAppConfig({ ...channels.whatsapp, ...(req.body || {}) });
    const result = await testWhatsAppConfig(wa);
    res.json(result);
    return;
  }

  res.status(400).json({ success: false, error: `Unsupported channel: ${channel}` });
});

router.post('/api/channels/send-test/:channel', async (req, res) => {
  const channel = String(req.params.channel || '').toLowerCase();
  const channels = resolveChannelsConfig();

  if (channel === 'telegram') {
    try {
      await _telegramChannel.sendToAllowed('🔥 Prometheus test message - Telegram is connected!');
      res.json({ success: true });
    } catch (err: any) {
      res.json({ success: false, error: String(err?.message || err) });
    }
    return;
  }

  if (channel === 'discord') {
    const dc = normalizeDiscordConfig({ ...channels.discord, ...(req.body || {}) });
    const text = String(req.body?.text || '🦞 Prometheus test message - Discord is connected!');
    if (dc.webhookUrl) {
      try {
        const resp = await fetch(dc.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content: text }),
        });
        if (!resp.ok) {
          const body = await resp.text();
          res.json({ success: false, error: body || `Discord webhook HTTP ${resp.status}` });
          return;
        }
        res.json({ success: true });
      } catch (err: any) {
        res.json({ success: false, error: String(err?.message || err) });
      }
      return;
    }
    if (!dc.botToken || !dc.channelId) {
      res.json({ success: false, error: 'Provide Discord webhook URL or bot token + channel ID' });
      return;
    }
    try {
      const resp = await fetch(`https://discord.com/api/v10/channels/${encodeURIComponent(dc.channelId)}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${dc.botToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ content: text }),
      });
      const data: any = await resp.json();
      if (!resp.ok) {
        res.json({ success: false, error: data?.message || `Discord API ${resp.status}` });
        return;
      }
      res.json({ success: true, messageId: data?.id });
    } catch (err: any) {
      res.json({ success: false, error: String(err?.message || err) });
    }
    return;
  }

  if (channel === 'whatsapp') {
    const wa = normalizeWhatsAppConfig({ ...channels.whatsapp, ...(req.body || {}) });
    const to = String(req.body?.to || wa.testRecipient || '').trim();
    const text = String(req.body?.text || 'Prometheus test message - WhatsApp is connected!');
    if (!wa.accessToken || !wa.phoneNumberId || !to) {
      res.json({ success: false, error: 'Provide WhatsApp access token, phone number ID, and test recipient number' });
      return;
    }
    try {
      const resp = await fetch(`https://graph.facebook.com/v20.0/${encodeURIComponent(wa.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${wa.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: text },
        }),
      });
      const data: any = await resp.json();
      if (!resp.ok) {
        res.json({ success: false, error: data?.error?.message || `WhatsApp API ${resp.status}` });
        return;
      }
      res.json({ success: true, messageId: data?.messages?.[0]?.id || null });
    } catch (err: any) {
      res.json({ success: false, error: String(err?.message || err) });
    }
    return;
  }

  res.status(400).json({ success: false, error: `Unsupported channel: ${channel}` });
});

export function sanitizeAgentId(value: any): string { return _sanitizeAgentId(value); }
export function normalizeAgentsForSave(agents: any[]): any[] { return _normalizeAgentsForSave(agents); }

function _sanitizeAgentId(value: any): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeAgentVoiceProfile(raw: any): any | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const normalized: any = {};
  const mode = String(raw.mode || raw.voiceMode || '').trim();
  const provider = String(raw.provider || raw.voiceProvider || '').trim();
  const voice = String(raw.voice || raw.voiceId || '').trim();
  const fallbackProvider = String(raw.fallbackProvider || raw.fallback_provider || '').trim();
  const fallbackVoice = String(raw.fallbackVoice || raw.fallback_voice || '').trim();
  if (mode) normalized.mode = mode;
  if (provider) normalized.provider = provider;
  if (voice) normalized.voice = voice;
  if (fallbackProvider) normalized.fallbackProvider = fallbackProvider;
  if (fallbackVoice) normalized.fallbackVoice = fallbackVoice;
  return Object.keys(normalized).length ? normalized : undefined;
}

function normalizeAgentDefinition(raw: any, fallbackId?: string): any {
  const id = _sanitizeAgentId(raw?.id || fallbackId || '');
  const normalized: any = {
    id,
    name: String(raw?.name || id || 'Agent').trim() || 'Agent',
  };
  if (raw?.description !== undefined) normalized.description = String(raw.description || '').trim();
  if (raw?.emoji !== undefined) normalized.emoji = String(raw.emoji || '').trim();
  if (raw?.pet !== undefined) {
    // Pixel pet id (mirrors src/gateway/agents/agent-normalize.ts). Empty/invalid drops the key = "auto".
    const pet = String(raw.pet || '').trim().toLowerCase();
    if (/^[a-z0-9-]{1,24}$/.test(pet)) normalized.pet = pet;
  }
  if (raw?.identity && typeof raw.identity === 'object') normalized.identity = raw.identity;
  if (raw?.roleType !== undefined) normalized.roleType = String(raw.roleType || '').trim();
  if (raw?.teamRole !== undefined) normalized.teamRole = String(raw.teamRole || '').trim();
  if (raw?.teamAssignment !== undefined) normalized.teamAssignment = String(raw.teamAssignment || '').trim();
  if (raw?.workspace !== undefined) normalized.workspace = String(raw.workspace || '').trim();
  if (raw?.executionWorkspace !== undefined) normalized.executionWorkspace = String(raw.executionWorkspace || '').trim();
  if (Array.isArray(raw?.allowedWorkPaths)) normalized.allowedWorkPaths = raw.allowedWorkPaths.map((s: any) => String(s || '').trim()).filter(Boolean);
  if (raw?.marketplaceProfile && typeof raw.marketplaceProfile === 'object') normalized.marketplaceProfile = raw.marketplaceProfile;
  if (raw?.model !== undefined) normalized.model = String(raw.model || '').trim();
  if (raw?.voice !== undefined) {
    const voice = normalizeAgentVoiceProfile(raw.voice);
    if (voice) normalized.voice = voice;
  }
  if (Array.isArray(raw?.skillIds)) {
    normalized.skillIds = Array.from(new Set(raw.skillIds.map((s: any) => String(s || '').trim()).filter(Boolean)));
  }
  if (typeof raw?.default === 'boolean') normalized.default = raw.default;
  if (raw?.maxSteps !== undefined) {
    const n = Number(raw.maxSteps);
    if (Number.isFinite(n) && n > 0) normalized.maxSteps = Math.floor(n);
  }
  if (raw?.tools && typeof raw.tools === 'object') {
    normalized.tools = {};
    if (Array.isArray(raw.tools.allow)) normalized.tools.allow = raw.tools.allow.map((s: any) => String(s || '').trim()).filter(Boolean);
    if (Array.isArray(raw.tools.deny)) normalized.tools.deny = raw.tools.deny.map((s: any) => String(s || '').trim()).filter(Boolean);
    if (!normalized.tools.allow && !normalized.tools.deny) delete normalized.tools;
  }
  if (Array.isArray(raw?.bindings)) {
    normalized.bindings = raw.bindings
      .filter((b: any) => b && ['telegram', 'discord', 'whatsapp'].includes(String(b.channel || '')))
      .map((b: any) => ({
        channel: String(b.channel),
        ...(b.accountId ? { accountId: String(b.accountId) } : {}),
        ...(b.peerId ? { peerId: String(b.peerId) } : {}),
      }));
  }
  // Preserve dynamic subagent metadata so it survives round-trips through the settings UI
  if (raw?.subagentType !== undefined) normalized.subagentType = raw.subagentType;
  if (raw?.scheduleId !== undefined) normalized.scheduleId = String(raw.scheduleId || '').trim();
  if (raw?.scheduleName !== undefined) normalized.scheduleName = String(raw.scheduleName || '').trim();
  if (raw?.createdAt !== undefined) normalized.createdAt = raw.createdAt;
  if (raw?.createdBy !== undefined) normalized.createdBy = raw.createdBy;
  if (Array.isArray(raw?.allowed_tools)) normalized.allowed_tools = raw.allowed_tools;
  if (Array.isArray(raw?.forbidden_tools)) normalized.forbidden_tools = raw.forbidden_tools;
  if (Array.isArray(raw?.constraints)) normalized.constraints = raw.constraints;
  if (raw?.system_instructions !== undefined) normalized.system_instructions = String(raw.system_instructions || '').trim();
  if (raw?.success_criteria !== undefined) normalized.success_criteria = String(raw.success_criteria || '').trim();
  if (raw?.teamId !== undefined) normalized.teamId = String(raw.teamId || '').trim();
  // Preserve isTeamManager flag
  if (typeof raw?.isTeamManager === 'boolean') normalized.isTeamManager = raw.isTeamManager;
  return normalized;
}

function _normalizeAgentsForSave(incomingAgents: any[]): any[] {
  const out: any[] = [];
  const seen = new Set<string>();
  for (const raw of incomingAgents || []) {
    const n = normalizeAgentDefinition(raw);
    if (!n.id || seen.has(n.id)) continue;
    seen.add(n.id);
    out.push(n);
  }
  const explicitMain = out.find((a) => a.id === 'main');
  if (explicitMain) {
    for (const a of out) a.default = a.id === 'main';
  } else {
    // When config does not define an explicit main agent, the synthetic main
    // agent returned by getAgents() owns the default role. No standalone/team
    // subagent should be marked default in persisted config.
    for (const a of out) {
      if (a.default === true) delete a.default;
    }
  }
  return out;
}

function findLastCronRunAt(agentId: string): number | null {
  const entries = getAgentRunHistory(agentId, 100);
  const hit = entries.find((e) => e.trigger === 'cron');
  return hit ? hit.finishedAt : null;
}

function resolveEffectiveAgentModel(cfg: any, agent: any, isManager: boolean, isTeamMember: boolean): { model: string; source: string; reasoningEffort?: string; reasoningSource?: string; providerId?: string; modelName?: string } {
  return resolveConfiguredAgentRouting(cfg, agent, {
    agentType: inferAgentModelDefaultType(agent, { isManager, isTeamMember }),
    isManager,
    isTeamMember,
    fallbackToPrimary: true,
  });
}

function getSubagentChatSessionId(agentId: string): string {
  return `subagent_chat_${_sanitizeAgentId(agentId)}`;
}

function getChannelSubagentChatSessionId(channel: string, accountId: string, agentId: string, peerId?: string): string {
  const bits = [
    'subagent_chat',
    _sanitizeAgentId(channel),
    _sanitizeAgentId(accountId),
    _sanitizeAgentId(agentId),
    peerId ? String(peerId).replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) : '',
  ].filter(Boolean);
  return bits.join('_');
}

function buildSubagentCallerContext(agentId: string, agent: any, mainWorkspace: string, artifactWorkspace: string): string {
  const intro = [
    '[SUBAGENT CHAT CONTEXT]',
    `You are chatting directly with the user as the configured agent "${agent?.name || agentId}" (id: ${agentId}).`,
    'This is a normal conversational thread using the main Prometheus chat runtime, not a one-off task dispatch.',
    'Treat greetings, check-ins, and small talk conversationally. Do not start with a filesystem scan unless the user asks for work or you genuinely need context.',
    'You still have your normal tools and can use them whenever they are useful or requested.',
    `Main workspace: ${mainWorkspace}`,
    `Subagent artifact workspace: ${artifactWorkspace}`,
    'Keep your own notes, scratch files, and subagent-specific artifacts in the artifact workspace when practical.',
  ];
  // AGENT.md + private MEMORY.md are injected exactly once by the shared
  // prompt-context helper after runtime actor roots have been resolved.
  return [...intro, '[/SUBAGENT CHAT CONTEXT]'].join('\n');
}

function seedSubagentSessionFromChatStore(agentId: string, sessionId: string, workspacePath: string, pendingMessage?: string): void {
  setWorkspace(sessionId, workspacePath);
  const session = getSession(sessionId);
  const sessionWasEmpty = !Array.isArray(session.history) || session.history.length === 0;
  const prior = getSubagentChatHistory(agentId, 80);
  const pending = String(pendingMessage || '').trim();
  // The HTTP/channel adapters persist the incoming user row before entering
  // the shared runtime. Do not seed that same row and then let
  // runInteractiveTurn append it again on a brand-new session.
  const seedMessages = pending && prior.length > 0
    && prior[prior.length - 1]?.role === 'user'
    && String(prior[prior.length - 1]?.content || '').trim() === pending
    ? prior.slice(0, -1)
    : prior;
  if (sessionWasEmpty) {
    for (const msg of seedMessages) {
      if (msg.role !== 'user' && msg.role !== 'agent') continue;
      addMessage(sessionId, {
        role: msg.role === 'user' ? 'user' : 'assistant',
        content: String(msg.content || ''),
        timestamp: Number(msg.ts || Date.now()) || Date.now(),
        channel: 'web',
        commentaryContext: msg.commentaryContext,
        visibleReasoningSummary: msg.visibleReasoningSummary,
        processEntries: msg.processEntries,
        liveTraceEntries: msg.liveTraceEntries,
      }, {
        disableCompactionCheck: true,
        disableMemoryFlushCheck: true,
      });
    }
  }
  const state = getSubagentChatContextState(agentId);
  const stateIsNewer = Number(state.contextSummaryUpdatedAt || 0) > Number(session.contextSummaryUpdatedAt || 0);
  if (state.latestContextSummary && (stateIsNewer || !session.latestContextSummary)) {
    if (!sessionWasEmpty && seedMessages.length > 0) {
      // The shared agent-chat store is the durable active tail for this
      // subagent. If it has a newer compaction summary than this session,
      // replace the old raw transcript before restoring the summary; otherwise
      // pre-compaction rows would be replayed beside the new summary.
      replaceHistory(sessionId, seedMessages
        .filter((msg) => msg.role === 'user' || msg.role === 'agent')
        .map((msg) => ({
          role: msg.role === 'agent' ? 'assistant' : 'user',
          content: String(msg.content || ''),
          timestamp: Number(msg.ts || Date.now()) || Date.now(),
          channel: 'web',
          commentaryContext: msg.commentaryContext,
          visibleReasoningSummary: msg.visibleReasoningSummary,
          processEntries: msg.processEntries,
          liveTraceEntries: msg.liveTraceEntries,
        })), { resetCompaction: true });
    }
    restoreSessionContextState(sessionId, {
      latestContextSummary: state.latestContextSummary,
      contextSummaryUpdatedAt: state.contextSummaryUpdatedAt,
      // The shared store returns the active tail, so the summary precedes the
      // restored messages rather than indexing into the pre-compaction history.
      contextStartIndex: 0,
    });
  }
}

function getActiveSubagentStoreMessages(sessionId: string): Array<Record<string, any>> {
  return getActiveHistoryForPersistence(sessionId, 80).map((message: any) => ({
    ...message,
    role: message?.role === 'assistant' ? 'agent' : message?.role,
    ts: Number(message?.timestamp || Date.now()) || Date.now(),
  }));
}

function createSSESender(res: any): (event: string, data: any) => void {
  return (type: string, data: any) => {
    try {
      if (res.destroyed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
    } catch {
      // Ignore broken pipe / closed client writes.
    }
  };
}

type SubagentChatStreamFrame = {
  seq: number;
  type: string;
  at: number;
  data: Record<string, any>;
};

type SubagentChatStreamState = {
  agentId: string;
  streamId: string;
  startedAt: number;
  updatedAt: number;
  active: boolean;
  nextSeq: number;
  events: SubagentChatStreamFrame[];
  completedAt?: number;
};

const subagentChatStreams = new Map<string, SubagentChatStreamState>();
const SUBAGENT_CHAT_STREAM_MAX_EVENTS = 12_000;
const SUBAGENT_CHAT_STREAM_TTL_MS = 45 * 60 * 1000;

function getSubagentChatStream(agentId: string): SubagentChatStreamState | null {
  const id = _sanitizeAgentId(agentId);
  if (!id) return null;
  return subagentChatStreams.get(id) || null;
}

function pruneSubagentChatStreams(): void {
  const cutoff = Date.now() - SUBAGENT_CHAT_STREAM_TTL_MS;
  for (const [agentId, stream] of subagentChatStreams.entries()) {
    if (!stream.active && Number(stream.completedAt || stream.updatedAt || 0) < cutoff) {
      subagentChatStreams.delete(agentId);
    }
  }
}

function beginSubagentChatStream(agentId: string): SubagentChatStreamState {
  pruneSubagentChatStreams();
  const id = _sanitizeAgentId(agentId);
  const stream: SubagentChatStreamState = {
    agentId: id,
    streamId: crypto.randomUUID(),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    active: true,
    nextSeq: 1,
    events: [],
  };
  subagentChatStreams.set(id, stream);
  return stream;
}

function finishSubagentChatStream(agentId: string, streamId: string): void {
  const stream = getSubagentChatStream(agentId);
  if (!stream || stream.streamId !== streamId) return;
  stream.active = false;
  stream.completedAt = Date.now();
  stream.updatedAt = stream.completedAt;
}

function appendSubagentChatStreamEvent(agentId: string, streamId: string, type: string, data: any): SubagentChatStreamFrame | null {
  const stream = getSubagentChatStream(agentId);
  if (!stream || stream.streamId !== streamId) return null;
  const frame: SubagentChatStreamFrame = {
    seq: stream.nextSeq++,
    type: String(type || 'event'),
    at: Date.now(),
    data: data && typeof data === 'object' ? { ...data } : {},
  };
  const prose = roomProseFor(stream, streamId);
  if (recordRoomProse(prose, type, frame.data, frame.at)) prose.seq = frame.seq;
  stream.events.push(frame);
  if (stream.events.length > SUBAGENT_CHAT_STREAM_MAX_EVENTS) {
    stream.events.splice(0, stream.events.length - SUBAGENT_CHAT_STREAM_MAX_EVENTS);
  }
  stream.updatedAt = frame.at;
  try {
    broadcastWS({
      type: 'subagent_chat_stream_event',
      agentId: stream.agentId,
      streamId: stream.streamId,
      seq: frame.seq,
      event: frame.type,
      at: frame.at,
      data: frame.data,
    });
  } catch {}
  return frame;
}

async function runSubagentChatTurn(
  agentId: string,
  agent: any,
  message: string,
  timeoutMs: number,
  sendSSE?: (event: string, data: any) => void,
  externalAbortSignal?: { aborted: boolean; signal?: AbortSignal },
  visionAttachments?: RuntimeVisionAttachment[],
  options?: {
    sessionIdOverride?: string;
    runtimeIdOverride?: string;
    source?: string;
    seedFromSharedChatStore?: boolean;
    callerContextExtra?: string;
    clientMessageId?: string;
    traceFrames?: SubagentChatStreamFrame[];
    /** Opened by the turn itself, so the frames never become uploads or chat history. */
    attachmentPreviews?: unknown;
  },
): Promise<{ result: InteractiveTurnResult; historyEntry: any; messages: any[] }> {
  const startedAt = Date.now();
  const cfg = getConfig().getConfig() as any;
  const teamMemberIds = getTeamMemberAgentIds();
  const allTeams = listManagedTeams();
  const isManager = !!(agent as any)?.isTeamManager || allTeams.some((team: any) => String(team?.managerAgentId || '').trim() === agentId);
  const effectiveModel = resolveEffectiveAgentModel(cfg, agent, isManager, teamMemberIds.has(agentId));
  const mainWorkspace = getConfig().getWorkspacePath();
  const artifactWorkspace = ensureAgentWorkspace(agent);
  const sessionId = options?.sessionIdOverride || getSubagentChatSessionId(agentId);
  if (options?.seedFromSharedChatStore !== false) {
    seedSubagentSessionFromChatStore(agentId, sessionId, mainWorkspace, message);
  } else {
    setWorkspace(sessionId, mainWorkspace);
  }
  // Direct subagent chat is one long per-agent thread. Reset category expansion
  // each turn so the tool surface stays intent-scoped instead of accumulating.
  setActivatedToolCategories(sessionId, []);
  const callerContext = [
    buildSubagentCallerContext(agentId, agent, mainWorkspace, artifactWorkspace),
    options?.callerContextExtra,
  ].filter(Boolean).join('\n\n');
  const managerTeam = isManager
    ? allTeams.find((team: any) => String(team?.managerAgentId || '').trim() === agentId || String((agent as any)?.teamId || '').trim() === team.id)
    : null;
  setRuntimeActorContext(sessionId, {
    kind: isManager ? 'manager' : 'agent',
    surface: 'direct_chat',
    agentId,
    displayName: String(agent?.identity?.displayName || agent?.name || agentId),
    teamId: managerTeam?.id,
    teamName: managerTeam?.name,
    identityRoot: artifactWorkspace,
    memoryRoot: artifactWorkspace,
    executionRoot: mainWorkspace,
    allowedWorkPaths: [mainWorkspace, artifactWorkspace],
  });
  const abortSignal = externalAbortSignal || { aborted: false };
  const baseEmit = sendSSE || (() => {});
  const ownedRuntimeId = options?.runtimeIdOverride
    ? undefined
    : registerLiveRuntime({
      kind: 'subagent',
      label: `Subagent chat - ${agent.name || agentId}`,
      sessionId,
      agentId,
      source: options?.source || 'subagent_chat',
      detail: message.slice(0, 160),
      abortSignal,
      recoveryPolicy: 'mark_interrupted',
      recoveryData: {
        message,
        source: options?.source || 'subagent_chat',
      },
    });
  const runtimeId = options?.runtimeIdOverride || ownedRuntimeId;
  const persistRuntimeTrace = (event: string, data: any): void => {
    if (!runtimeId) return;
    const trace = buildDurableChatTraceFromFrames(options?.traceFrames || [], `subagent_${agentId}`) || [];
    const visibleReasoningSummary = trace
      .filter((entry: any) => entry?.type === 'think' || entry?.type === 'preamble')
      .map((entry: any) => String(entry?.text || '').trim())
      .filter(Boolean)
      .join('\n')
      .slice(-4_000);
    updateLiveRuntimeCheckpoint(runtimeId, {
      event,
      ...(data?.message ? { message: String(data.message).slice(0, 1_000) } : {}),
      ...(data?.action || data?.name ? { toolName: String(data.action || data.name) } : {}),
      ...(data?.result ? { result: String(data.result).slice(0, 1_200) } : {}),
      processEntries: trace.slice(-320),
      liveTraceEntries: trace.slice(-320),
      commentaryContext: buildDurableCommentaryContext({
        liveTraceEntries: trace,
        visibleReasoningSummary,
      }),
      visibleReasoningSummary,
    }, { persist: event === 'final' || event === 'error' });
  };

  let timeoutHandle: NodeJS.Timeout | undefined;
  let settled = false;
  let rejectTimeout: ((reason?: any) => void) | undefined;
  const clearInactivityTimeout = () => {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }
  };
  const resetInactivityTimeout = () => {
    if (settled) return;
    clearInactivityTimeout();
    timeoutHandle = setTimeout(() => {
      if (settled) return;
      abortSignal.aborted = true;
      rejectTimeout?.(new Error(`Subagent chat timeout after ${timeoutMs}ms of inactivity`));
    }, timeoutMs);
    if (typeof (timeoutHandle as any)?.unref === 'function') (timeoutHandle as any).unref();
  };
  const timeoutErr = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  const emit = (event: string, data: any) => {
    resetInactivityTimeout();
    captureRoomRuntimeProse(runtimeId, runtimeId || '', event, data);
    baseEmit(event, data);
    persistRuntimeTrace(event, data);
  };

  try {
    // Resolve before arming the timer: a synchronous policy failure would
    // otherwise leave an unobserved rejecting timeout behind.
    const turnOptions = { directSubagentChat: true, toolFilter: resolveAgentToolFilter(agentId) } as const;
    resetInactivityTimeout();
    const result = await Promise.race([
      _runInteractiveTurn(
        message,
        sessionId,
        emit,
        undefined,
        abortSignal,
        callerContext,
        effectiveModel.reasoningEffort
          ? { enabled: true, level: effectiveModel.reasoningEffort as any }
          : undefined,
        Array.isArray(visionAttachments) && visionAttachments.length > 0 ? visionAttachments : undefined,
        getAttachmentContext().videoPreviews(options?.attachmentPreviews),
        effectiveModel.model || undefined,
        // Same tool system as main chat; an allowed_tools list makes it a minimal agent.
        turnOptions,
      ),
      timeoutErr,
    ]).finally(() => {
      settled = true;
      clearInactivityTimeout();
    });

    if (abortSignal.aborted) {
      throw new Error('Subagent chat stopped.');
    }

    const finishedAt = Date.now();
    const reply = String(result?.text || '').trim() || '(No response text returned.)';
    const sessionAfterTurn = getSession(sessionId);
    setSubagentChatContextState(agentId, {
      latestContextSummary: sessionAfterTurn.latestContextSummary,
      contextSummaryUpdatedAt: sessionAfterTurn.contextSummaryUpdatedAt,
    }, getActiveSubagentStoreMessages(sessionId));
    const agentMessage = appendSubagentChatMessage(agentId, {
      id: options?.clientMessageId ? `${options.clientMessageId}_agent` : undefined,
      role: 'agent',
      content: reply,
      metadata: {
        source: options?.source || 'subagent_chat',
        channelSource: options?.source,
        success: true,
        mode: result?.type || 'chat',
        durationMs: finishedAt - startedAt,
        model: effectiveModel.model,
        modelSource: effectiveModel.source,
        // Keep the same completed-turn presentation data as main chat. This
        // remains outside the prompt transcript, but survives a reload so the
        // mobile subagent view can show touched files and delivered artifacts.
        artifacts: Array.isArray(result?.artifacts) && result.artifacts.length ? result.artifacts : undefined,
        generatedImages: Array.isArray(result?.generatedImages) && result.generatedImages.length ? result.generatedImages : undefined,
        generatedVideos: Array.isArray(result?.generatedVideos) && result.generatedVideos.length ? result.generatedVideos : undefined,
        canvasFiles: Array.isArray(result?.canvasFiles) && result.canvasFiles.length ? result.canvasFiles : undefined,
        fileChanges: result?.fileChanges || undefined,
        productCarousel: result?.productCarousel || undefined,
        richArtifacts: Array.isArray(result?.richArtifacts) && result.richArtifacts.length ? result.richArtifacts : undefined,
        goalCompletionReport: result?.goalCompletionReport || undefined,
        processEntries: buildDurableChatTraceFromFrames(options?.traceFrames || [], `subagent_${agentId}`),
      },
    });
    broadcastWS({ type: 'subagent_chat_message', agentId, message: agentMessage });

    const historyEntry = recordAgentRun({
      agentId,
      agentName: agent.name || agentId,
      trigger: 'manual',
      success: true,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      stepCount: undefined,
      error: undefined,
      resultPreview: reply,
    });

    if (ownedRuntimeId) finishLiveRuntime(ownedRuntimeId);
    return {
      result,
      historyEntry,
      messages: getSubagentChatHistory(agentId, 100),
    };
  } catch (err: any) {
    if (abortSignal.aborted) {
      const sessionAfterAbort = getSession(sessionId);
      setSubagentChatContextState(agentId, {
        latestContextSummary: sessionAfterAbort.latestContextSummary,
        contextSummaryUpdatedAt: sessionAfterAbort.contextSummaryUpdatedAt,
      }, getActiveSubagentStoreMessages(sessionId));
      const interruptedTrace = buildDurableChatTraceFromFrames(options?.traceFrames || [], `subagent_${agentId}`);
      const interruptedCommentary = buildDurableCommentaryContext({ liveTraceEntries: interruptedTrace });
      const interruptedMessage = appendSubagentChatMessage(agentId, {
        id: options?.clientMessageId ? `${options.clientMessageId}_agent_interrupted` : undefined,
        role: 'agent',
        content: '[Interrupted — the subagent checkpoint was preserved for the next turn.]',
        commentaryContext: interruptedCommentary || undefined,
        processEntries: interruptedTrace,
        liveTraceEntries: interruptedTrace,
        metadata: {
          source: options?.source || 'subagent_chat',
          channelSource: options?.source,
          success: false,
          interrupted: true,
          processEntries: interruptedTrace,
          liveTraceEntries: interruptedTrace,
          commentaryContext: interruptedCommentary || undefined,
        },
      });
      broadcastWS({ type: 'subagent_chat_message', agentId, message: interruptedMessage });
      if (ownedRuntimeId) finishLiveRuntime(ownedRuntimeId);
      throw err;
    }
    const sessionAfterFailure = getSession(sessionId);
    setSubagentChatContextState(agentId, {
      latestContextSummary: sessionAfterFailure.latestContextSummary,
      contextSummaryUpdatedAt: sessionAfterFailure.contextSummaryUpdatedAt,
    }, getActiveSubagentStoreMessages(sessionId));
    const failedTrace = buildDurableChatTraceFromFrames(options?.traceFrames || [], `subagent_${agentId}`);
    const failedCommentary = buildDurableCommentaryContext({ liveTraceEntries: failedTrace });
    const agentMessage = appendSubagentChatMessage(agentId, {
      id: options?.clientMessageId ? `${options.clientMessageId}_agent_error` : undefined,
      role: 'agent',
      content: `Error: ${err.message}`,
      commentaryContext: failedCommentary || undefined,
      processEntries: failedTrace,
      liveTraceEntries: failedTrace,
      metadata: {
        source: options?.source || 'subagent_chat',
        channelSource: options?.source,
        success: false,
        processEntries: failedTrace,
        liveTraceEntries: failedTrace,
        commentaryContext: failedCommentary || undefined,
      },
    });
    broadcastWS({ type: 'subagent_chat_message', agentId, message: agentMessage });
    if (ownedRuntimeId) finishLiveRuntime(ownedRuntimeId);
    throw err;
  }
}

export async function runSubagentChatTurnFromChannel(params: {
  agentId: string;
  message: string;
  source: string;
  accountId?: string;
  peerId?: string;
  userLabel?: string;
  timeoutMs?: number;
  sessionId?: string;
  seedFromSharedChatStore?: boolean;
  callerContextExtra?: string;
}): Promise<{ result: { type: string; text: string; thinking?: string }; historyEntry: any; messages: any[] }> {
  const agentId = _sanitizeAgentId(params.agentId);
  const agent = getAgentById(agentId);
  if (!agent) throw new Error(`Agent "${agentId}" not found`);
  if (!_runInteractiveTurn) throw new Error('Subagent chat runtime is not initialized');

  const message = String(params.message || '').trim();
  if (!message) throw new Error('message is required');

  const timeoutMs = Number.isFinite(Number(params.timeoutMs)) && Number(params.timeoutMs) > 0
    ? Math.floor(Number(params.timeoutMs))
    : 300000;
  const source = String(params.source || 'external_subagent_chat').trim() || 'external_subagent_chat';
  const accountId = String(params.accountId || 'default').trim() || 'default';
  const peerId = params.peerId ? String(params.peerId) : undefined;
  const sessionId = params.sessionId || getChannelSubagentChatSessionId(source, accountId, agentId, peerId);
  const content = params.userLabel ? `[${params.userLabel}]\n${message}` : message;

  const userMessage = appendSubagentChatMessage(agentId, {
    role: 'user',
    content,
    metadata: {
      source,
      accountId,
      peerId,
    },
  });
  broadcastWS({ type: 'subagent_chat_message', agentId, message: userMessage });

  const traceFrames: SubagentChatStreamFrame[] = [];
  let traceSeq = 0;
  const captureTrace = (event: string, data: any) => {
    traceFrames.push({
      seq: ++traceSeq,
      type: String(event || 'event'),
      at: Date.now(),
      data: data && typeof data === 'object' ? { ...data } : {},
    });
  };

  return runSubagentChatTurn(
    agentId,
    agent,
    content,
    timeoutMs,
    captureTrace,
    undefined,
    undefined,
    {
      sessionIdOverride: sessionId,
      source,
      seedFromSharedChatStore: params.seedFromSharedChatStore,
      callerContextExtra: params.callerContextExtra,
      traceFrames,
    },
  );
}

/**
 * One-off agent task: the "Run task" buttons (desktop + mobile), Telegram agent
 * dispatch and team schedule_job run_now. Runs through the same shared
 * runInteractiveTurn/handleChat runtime as direct subagent chat (same tools,
 * policy, approvals, recovery and traces). Replaces the retired Reactor /
 * node_call spawner. Each run gets its own fresh session; the user message and
 * reply are recorded in the agent's chat thread so the run stays visible.
 */
export async function runAgentTaskOnce(params: {
  agentId: string;
  task: string;
  context?: string;
  timeoutMs?: number;
  source?: string;
}): Promise<{
  agentId: string;
  agentName: string;
  success: boolean;
  result: string;
  error?: string;
  durationMs: number;
  stepCount?: number;
  historyEntry?: any;
}> {
  const agentId = _sanitizeAgentId(params.agentId);
  const agent = getAgentById(agentId);
  const startedAt = Date.now();
  if (!agent) {
    return { agentId, agentName: agentId, success: false, result: '', error: `Agent "${agentId}" not found`, durationMs: 0 };
  }
  const agentName = String(agent.name || agentId);
  try {
    const run = await runSubagentChatTurnFromChannel({
      agentId,
      message: params.task,
      source: params.source || 'agent_task',
      timeoutMs: params.timeoutMs,
      sessionId: `subagent_task_${agentId}_${startedAt}`,
      seedFromSharedChatStore: false,
      callerContextExtra: params.context,
    });
    return {
      agentId,
      agentName,
      success: true,
      result: String(run.result?.text || ''),
      durationMs: Date.now() - startedAt,
      historyEntry: run.historyEntry,
    };
  } catch (err: any) {
    const finishedAt = Date.now();
    const error = String(err?.message || err);
    const historyEntry = recordAgentRun({
      agentId,
      agentName,
      trigger: 'manual',
      success: false,
      startedAt,
      finishedAt,
      durationMs: finishedAt - startedAt,
      stepCount: undefined,
      error,
      resultPreview: undefined,
    });
    return { agentId, agentName, success: false, result: '', error, durationMs: finishedAt - startedAt, historyEntry };
  }
}

router.get('/api/agents', (_req, res) => {
  const cfg = getConfig().getConfig() as any;
  const explicitAgents = Array.isArray(cfg.agents) ? cfg.agents : [];
  const teamMemberIds = getTeamMemberAgentIds();
  const allTeams = listManagedTeams();

  // Member map: agentId -> first team that lists them in subagentIds[]
  const agentTeamMap = new Map<string, { teamId: string; teamName: string; teamEmoji: string }>();
  for (const team of allTeams) {
    for (const subId of team.subagentIds || []) {
      if (!agentTeamMap.has(subId)) {
        agentTeamMap.set(subId, { teamId: team.id, teamName: team.name, teamEmoji: team.emoji || '\uD83C\uDFE0' });
      }
    }
  }

  // Manager map: find agents with isTeamManager=true and match them to a team by id convention.
  // Convention: <keyword>_manager matches team whose id contains that keyword.
  // e.g. intel_manager -> team_intel, trading_manager -> team_trade_*
  const managerTeamMap = new Map<string, { teamId: string; teamName: string; teamEmoji: string }>();
  for (const agentDef of explicitAgents) {
    if (!(agentDef as any).isTeamManager) continue;
    const agentId = _sanitizeAgentId((agentDef as any).id);
    if (!agentId || managerTeamMap.has(agentId)) continue;
    const keyword = agentId.replace(/_manager$/, '');
    const matched = allTeams.find(t =>
      t.id.replace(/^team_/, '').startsWith(keyword) ||
      t.id.includes(keyword) ||
      t.name.toLowerCase().replace(/\s+/g, '_').includes(keyword)
    );
    if (matched) {
      managerTeamMap.set(agentId, { teamId: matched.id, teamName: matched.name, teamEmoji: matched.emoji || '\uD83C\uDFE0' });
    }
  }

  const liveStarts = new Map<string, number>();
  for (const r of listLiveRuntimes()) if (r.agentId && r.status === 'running' && !r.abortRequestedAt) liveStarts.set(r.agentId, Math.max(r.startedAt, liveStarts.get(r.agentId) || 0));
  const agents = getAgents().map((agent) => {
    const workspace = resolveAgentWorkspace(agent as any);
    const lastRun = getAgentLastRun(agent.id);
    const isManager = !!(agent as any).isTeamManager || managerTeamMap.has(agent.id);
	    const teamInfo = agentTeamMap.get(agent.id) || managerTeamMap.get(agent.id);
	    const effectiveModel = resolveEffectiveAgentModel(cfg, agent, isManager, teamMemberIds.has(agent.id));
      const teamWorkspacePath = teamInfo?.teamId ? getTeamWorkspacePath(teamInfo.teamId) : null;
	    return {
	      ...agent,
	      workspaceResolved: workspace,
        workspaceDefault: teamWorkspacePath || workspace,
        teamWorkspacePath,
	      workspaceExists: fs.existsSync(workspace),
      isSynthetic: agent.id === 'main' && !explicitAgents.some((a: any) => _sanitizeAgentId(a.id) === 'main'),
      lastRun: lastRun || null,
      liveStartedAt: liveStarts.get(agent.id) || 0,
      lastHeartbeatAt: findLastCronRunAt(agent.id),
      isTeamMember: teamMemberIds.has(agent.id),
      isTeamManager: isManager,
      teamId: teamInfo?.teamId || null,
      teamName: teamInfo?.teamName || null,
      teamEmoji: teamInfo?.teamEmoji || null,
      effectiveModel: effectiveModel.model,
      effectiveModelProvider: effectiveModel.providerId || '',
      effectiveModelName: effectiveModel.modelName || '',
      effectiveModelSource: effectiveModel.source,
      effectiveReasoningEffort: effectiveModel.reasoningEffort || '',
      effectiveReasoningSource: effectiveModel.reasoningSource || '',
    };
  });
  const defaultAgent = agents.find((a) => a.id === 'main') || agents.find((a) => a.default) || agents[0] || null;
  res.json({ success: true, agents, defaultAgentId: defaultAgent?.id || null, teamMemberIds: Array.from(teamMemberIds) });
});

router.get('/api/agents/history', (req, res) => {
  const agentId = String(req.query.agentId || '').trim() || undefined;
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
  res.json({ success: true, history: getAgentRunHistory(agentId, limit) });
});

function agentOwnsTask(agentId: string, task: TaskRecord | TaskSummary | null | undefined): boolean {
  if (!agentId || !task) return false;
  const standalone = String(task.subagentProfile || '').trim();
  const teamMember = String(task.teamSubagent?.agentId || '').trim();
  const proposalExecutor = String(
    (task as any).proposalExecutorAgentId
      || (task as any).proposalExecution?.teamExecution?.executorAgentId
      || '',
  ).trim();
  return standalone === agentId || teamMember === agentId || proposalExecutor === agentId;
}

function taskCanRecover(task: TaskRecord): boolean {
  const status = String(task.status || '').trim();
  if (!['needs_assistance', 'stalled', 'paused', 'awaiting_user_input', 'failed'].includes(status)) return false;
  return status !== 'paused' || task.pauseReason !== 'user_pause';
}

function summarizeAgentRunTask(agentId: string, task: TaskRecord): Record<string, any> {
  const plan = Array.isArray(task.plan) ? task.plan : [];
  const done = plan.filter((step: any) => step?.status === 'done' || step?.status === 'skipped').length;
  const latestJournal = Array.isArray(task.journal) ? task.journal[task.journal.length - 1] : null;
  const recoveryConversation = Array.isArray(task.recoveryConversation) ? task.recoveryConversation : [];
  const ownerKind = String(task.subagentProfile || '').trim() === agentId
    ? 'standalone'
    : String(task.teamSubagent?.agentId || '').trim() === agentId
      ? 'team_member'
      : 'team_manager';
  return {
    id: task.id,
    taskId: task.id,
    title: task.title || task.prompt || 'Task',
    taskName: task.title || task.prompt || 'Task',
    prompt: task.prompt || '',
    status: task.status,
    taskStatus: task.status,
    pauseReason: task.pauseReason || null,
    startedAt: task.startedAt,
    completedAt: task.completedAt || null,
    lastProgressAt: task.lastProgressAt,
    currentStepIndex: task.currentStepIndex || 0,
    stepCount: plan.length,
    completedSteps: done,
    totalSteps: plan.length,
    plan: plan.slice(0, 20),
    runtimeProgress: task.runtimeProgress || null,
    finalSummary: task.finalSummary || '',
    resultPreview: task.finalSummary || task.pauseAnalysis?.message || latestJournal?.content || '',
    pendingClarificationQuestion: task.pendingClarificationQuestion || '',
    pauseAnalysis: task.pauseAnalysis || null,
    recoveryConversationCount: recoveryConversation.length,
    latestRecoveryAt: recoveryConversation[recoveryConversation.length - 1]?.timestamp || null,
    canRecover: taskCanRecover(task),
    inProgress: ['queued', 'running', 'waiting_subagent'].includes(String(task.status || '')),
    source: task.taskKind || task.scheduleId ? 'schedule' : task.originatingSessionId ? 'handoff' : 'manual',
    trigger: task.taskKind || task.scheduleId ? 'schedule' : task.originatingSessionId ? 'handoff' : 'manual',
    ownerKind,
    sessionId: task.sessionId,
    originatingSessionId: task.originatingSessionId || null,
    teamSubagent: task.teamSubagent || null,
    executorProvider: task.executorProvider || null,
    managerEnabled: task.managerEnabled === true,
  };
}

router.get('/api/agents/:id/runs', (req, res) => {
  try {
    const agentId = _sanitizeAgentId(req.params.id);
    const agent = getAgentById(agentId);
    if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const runs = listTaskSummaries()
      // Older compact indexes may not yet contain the proposal executor field;
      // keep those as bounded candidates and verify ownership after loading.
      .filter((summary) => agentOwnsTask(agentId, summary) || !!summary.proposalTeamId)
      .sort((a, b) => Number(b.lastProgressAt || b.startedAt || 0) - Number(a.lastProgressAt || a.startedAt || 0))
      .slice(0, Math.max(limit, 20))
      .map((summary) => loadTask(summary.id))
      .filter((task): task is TaskRecord => !!task)
      .filter((task) => agentOwnsTask(agentId, task))
      .slice(0, limit)
      .map((task) => summarizeAgentRunTask(agentId, task));
    res.json({ success: true, agentId, runs });
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

router.get('/api/agents/:id/runs/:taskId', (req, res) => {
  try {
    const agentId = _sanitizeAgentId(req.params.id);
    const agent = getAgentById(agentId);
    if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    const task = loadTask(String(req.params.taskId || '').trim());
    if (!task || !agentOwnsTask(agentId, task)) return res.status(404).json({ success: false, error: 'Run not found for this agent' });
    res.json({
      success: true,
      agentId,
      run: summarizeAgentRunTask(agentId, task),
      task,
      evidenceBus: getEvidenceBusSnapshot(task.id) || null,
      // This run's own recorded edits, loaded only for the selected, already owner-checked
      // run: its task_<id> session, else the single completion row of exactly this task id
      // in this agent's chat (scheduled runs execute in the agent chat session).
      // Read-only, bounded chat peek: a Runs read never migrates or rewrites the chat file.
      fileChanges: runDetailFileChanges(agentId, task, { chatHistory: () => peekAgentChatRows(agentId) }),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

router.post('/api/agents/:id/runs/:taskId/recovery', async (req, res) => {
  try {
    const agentId = _sanitizeAgentId(req.params.id);
    const agent = getAgentById(agentId);
    if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    const task = loadTask(String(req.params.taskId || '').trim());
    if (!task || !agentOwnsTask(agentId, task)) return res.status(404).json({ success: false, error: 'Run not found for this agent' });
    const message = String(req.body?.message || '').trim();
    const attachmentPreviews = Array.isArray(req.body?.attachmentPreviews) ? req.body.attachmentPreviews : [];
    if (!message && attachmentPreviews.length === 0) return res.status(400).json({ success: false, error: 'message is required' });
    const visibleMessage = message || 'Please review the attached file(s).';
    const attachmentContext = await getAttachmentContext().buildAttachmentRuntimeContext(attachmentPreviews);
    const runtimeMessage = getAttachmentContext().appendAttachmentContextToMessage(visibleMessage, attachmentContext.block);
    const recovery = await handleTaskRecoveryMessage(task.id, runtimeMessage, {
      sourceSessionId: `subagent_run_${agentId}_${task.id}`,
      source: 'task_panel',
      visibleMessage,
      attachmentPreviews,
      visionAttachments: attachmentContext.visionAttachments,
    });
    const updated = loadTask(task.id) || task;
    res.json({
      success: true,
      handled: recovery.handled,
      resumed: recovery.resumed,
      action: recovery.action,
      reply: recovery.reply,
      run: summarizeAgentRunTask(agentId, updated),
      task: updated,
      evidenceBus: getEvidenceBusSnapshot(task.id) || null,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

router.get('/api/agents/:id/chat', (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
  // All retained rows (store-capped), so duplicate completions are counted beyond this page.
  const retained = getSubagentChatHistory(agentId, Number.MAX_SAFE_INTEGER);
  const messages = retained.slice(-limit);
  const lite = ['1', 'true', 'yes'].includes(String(req.query.lite || '').toLowerCase());
  if (lite) return res.json({ success: true, messages: messages.map(toLiteChatMessage) });
  // Read-only, bounded: a delegated run's completion row shows that run's own
  // recorded end-of-turn card (exact task id, owned by this agent). Nothing is persisted;
  // task records are read without creating the tasks directory, inside the same byte budget.
  res.json({ success: true, messages: hydrateAgentChatTaskFileChanges(agentId, messages, {
    loadTask: boundedTaskLoader(peekTaskFilePath),
    ownsTask: agentOwnsTask as any,
    completionCounts: countTaskCompletions(retained),
  }) });
});

router.post('/api/agents/:id/chat/voice-log', (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  const roleRaw = String(req.body?.role || '').trim().toLowerCase();
  const role = roleRaw === 'user' ? 'user' : 'agent';
  const content = String(req.body?.content || req.body?.text || '').trim();
  if (!content) return res.status(400).json({ success: false, error: 'content is required' });
  const source = String(req.body?.source || 'voice_agent_realtime').trim() || 'voice_agent_realtime';
  const message = appendSubagentChatMessage(agentId, {
    role,
    content,
    metadata: {
      source,
      channelSource: source,
      realtime: req.body?.realtime !== false,
    },
  });
  broadcastWS({ type: 'subagent_chat_message', agentId, message });
  res.json({ success: true, message, messages: getSubagentChatHistory(agentId, 100) });
});

router.get('/api/agents/:id/chat/stream', (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  try {
    pruneSubagentChatStreams();
    const after = Math.max(0, Math.floor(Number(req.query.after || 0)) || 0);
    const stream = getSubagentChatStream(agentId);
    if (req.query.view === 'live-tools') {
      let owned: Set<string> | undefined;
      return res.json(agentChatLiveTools(stream, listLiveRuntimes(), r => {
        if (r.agentId) return r.agentId === agentId;
        if (!r.taskId) return false;
        owned ??= new Set(listTaskSummaries({ status: ['running', 'waiting_subagent'] }).filter(t => agentOwnsTask(agentId, t)).map(t => t.id));
        return owned.has(r.taskId);
      }));
    }
    const events = stream
      ? stream.events
        .filter((frame) => Number(frame.seq || 0) > after)
        .map((frame) => ({
          seq: frame.seq,
          type: frame.type,
          at: frame.at,
          streamId: stream.streamId,
          data: frame.data || {},
        }))
      : [];
    res.json({
      success: true,
      agentId,
      active: !!stream?.active,
      stream: stream ? {
        streamId: stream.streamId,
        active: stream.active,
        startedAt: stream.startedAt,
        updatedAt: stream.updatedAt,
        completedAt: stream.completedAt || null,
        nextSeq: stream.nextSeq,
        firstSeq: stream.events[0]?.seq || 0,
        lastSeq: stream.events[stream.events.length - 1]?.seq || 0,
      } : null,
      events,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

router.post('/api/agents/:id/chat', async (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  if (!_runInteractiveTurn) return res.status(503).json({ success: false, error: 'Subagent chat runtime is not initialized' });

  const message = String(req.body?.message || '').trim();
  const visibleMessage = String(req.body?.visibleMessage || req.body?.visible_message || '').trim();
  const clientMessageId = String(req.body?.clientMessageId || req.body?.client_message_id || '').replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 160);
  if (!message) return res.status(400).json({ success: false, error: 'message is required' });

  const userMessage = appendSubagentChatMessage(agentId, {
    id: clientMessageId || undefined,
    role: 'user',
    content: visibleMessage || message,
    metadata: {
      source: String(req.body?.source || 'subagent_chat').trim() || 'subagent_chat',
      attachmentPreviews: Array.isArray(req.body?.attachmentPreviews) ? req.body.attachmentPreviews : undefined,
      runtimeMessage: visibleMessage && visibleMessage !== message ? message.slice(0, 2000) : undefined,
    },
  });
  broadcastWS({ type: 'subagent_chat_message', agentId, message: userMessage });

  const timeoutMs = Number.isFinite(Number(req.body?.timeoutMs)) && Number(req.body.timeoutMs) > 0
    ? Math.floor(Number(req.body.timeoutMs))
    : 300000;

  try {
    const attachmentContext = await getAttachmentContext().buildAttachmentRuntimeContext(req.body?.attachmentPreviews);
    const runtimeMessage = getAttachmentContext().appendAttachmentContextToMessage(message, attachmentContext.block);
    const traceFrames: SubagentChatStreamFrame[] = [];
    let traceSeq = 0;
    const captureTrace = (event: string, data: any) => {
      traceFrames.push({
        seq: ++traceSeq,
        type: String(event || 'event'),
        at: Date.now(),
        data: data && typeof data === 'object' ? { ...data } : {},
      });
    };
    const payload = await runSubagentChatTurn(
      agentId,
      agent,
      runtimeMessage,
      timeoutMs,
      captureTrace,
      undefined,
      attachmentContext.visionAttachments,
      { ...(clientMessageId ? { clientMessageId } : {}), traceFrames, attachmentPreviews: req.body?.attachmentPreviews },
    );
    res.json({ success: true, ...payload });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message, messages: getSubagentChatHistory(agentId, 100) });
  }
});

router.post('/api/agents/:id/chat/stream', async (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  if (!_runInteractiveTurn) return res.status(503).json({ success: false, error: 'Subagent chat runtime is not initialized' });

  const message = String(req.body?.message || '').trim();
  const visibleMessage = String(req.body?.visibleMessage || req.body?.visible_message || '').trim();
  const clientMessageId = String(req.body?.clientMessageId || req.body?.client_message_id || '').replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 160);
  if (!message) return res.status(400).json({ success: false, error: 'message is required' });

  const timeoutMs = Number.isFinite(Number(req.body?.timeoutMs)) && Number(req.body.timeoutMs) > 0
    ? Math.floor(Number(req.body.timeoutMs))
    : 300000;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  try { (res as any).flushHeaders?.(); } catch {}
  try { res.write(': connected\n\n'); } catch {}

  const retainedStream = beginSubagentChatStream(agentId);
  const baseSendSSE = createSSESender(res);
  let runtimeId: string | undefined;
  let lastNonHeartbeatSseAt = Date.now();
  let lastVisibleHeartbeatAt = 0;
  const sendSSE = (event: string, data: any) => {
    if (event !== 'heartbeat') lastNonHeartbeatSseAt = Date.now();
    baseSendSSE(event, data);
    appendSubagentChatStreamEvent(agentId, retainedStream.streamId, event, data);
  };
  sendSSE('progress_state', { source: 'none', reason: 'request_start', activeIndex: -1, total: 0, items: [] });
  const heartbeat = setInterval(() => {
    const now = Date.now();
    const idleMs = Math.max(0, now - lastNonHeartbeatSseAt);
    const payload: Record<string, any> = { state: 'processing', idleMs };
    if (idleMs >= 12_000 && now - lastVisibleHeartbeatAt >= 15_000) {
      lastVisibleHeartbeatAt = now;
      payload.message = idleMs >= 30_000
        ? `Still connected. Subagent is working (${Math.round(idleMs / 1000)}s since the last visible update).`
        : 'Still connected. Subagent is working...';
    }
    try {
      if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
    } catch {}
    sendSSE('heartbeat', payload);
  }, 5000);
  const isMobileStreamRequest = !!req.headers['x-pairing-token'];
  const abortController = new AbortController();
  const abortSignal = { aborted: false, signal: abortController.signal };
  const runtimeSessionId = getSubagentChatSessionId(agentId);
  const runtimeLabel = `Subagent chat - ${agent.name || agentId}`;
  const abortRun = () => {
    abortSignal.aborted = true;
    abortController.abort();
  };
  runtimeId = registerLiveRuntime({
    kind: 'subagent',
    label: runtimeLabel,
    sessionId: runtimeSessionId,
    agentId,
    source: isMobileStreamRequest ? 'mobile' : 'web',
    detail: message.slice(0, 160),
    abortSignal,
    onAbort: abortRun,
    recoveryPolicy: 'mark_interrupted',
    recoveryData: {
      message,
      visibleMessage,
      source: String(req.body?.source || 'subagent_chat').trim() || 'subagent_chat',
      clientMessageId,
    },
  });
  sendSSE('runtime_registered', {
    runtimeId,
    run: {
      id: runtimeId,
      kind: 'subagent',
      label: runtimeLabel,
      sessionId: runtimeSessionId,
      agentId,
      abortable: true,
      startedAt: Date.now(),
    },
  });
  let requestCompleted = false;
  req.on('aborted', () => {
    if (!requestCompleted && !isMobileStreamRequest) abortRun();
  });
  res.on('close', () => {
    if (!requestCompleted && !res.writableEnded) {
      if (isMobileStreamRequest) {
        console.log(`[channels] Mobile subagent stream disconnected - keeping ${agentId} run alive`);
        return;
      }
      abortRun();
    }
  });

  const userMessage = appendSubagentChatMessage(agentId, {
    id: clientMessageId || undefined,
    role: 'user',
    content: visibleMessage || message,
    metadata: {
      source: String(req.body?.source || 'subagent_chat').trim() || 'subagent_chat',
      attachmentPreviews: Array.isArray(req.body?.attachmentPreviews) ? req.body.attachmentPreviews : undefined,
      runtimeMessage: visibleMessage && visibleMessage !== message ? message.slice(0, 2000) : undefined,
    },
  });
  broadcastWS({ type: 'subagent_chat_message', agentId, message: userMessage });

  try {
    const attachmentContext = await getAttachmentContext().buildAttachmentRuntimeContext(req.body?.attachmentPreviews);
    const runtimeMessage = getAttachmentContext().appendAttachmentContextToMessage(message, attachmentContext.block);
    const payload = await runSubagentChatTurn(
      agentId,
      agent,
      runtimeMessage,
      timeoutMs,
      sendSSE,
      abortSignal,
      attachmentContext.visionAttachments,
      req.body?.voiceTarget?.kind === 'subagent' || req.body?.source === 'subagent_voice'
          ? {
            source: 'subagent_voice',
            clientMessageId,
            runtimeIdOverride: runtimeId,
            traceFrames: retainedStream.events,
            attachmentPreviews: req.body?.attachmentPreviews,
            callerContextExtra: [
              '[VOICE_AGENT_HANDOFF]',
              'This subagent voice turn was already routed by the selected subagent voice agent before durable work started.',
              `Voice target: ${agent.name || (agent as any).alias || agentId} (${agentId}).`,
              'Do not repeat a generic startup acknowledgement. Continue directly into the requested work and report progress naturally.',
              '[/VOICE_AGENT_HANDOFF]',
              '',
              '[SUBAGENT_VOICE_TURN]',
              `The user spoke this directly to this subagent (${agent.name || (agent as any).alias || agentId}) through its voice interface.`,
              'Answer as this subagent. Do not claim to be Prometheus. Do not say you will get a worker or ask Prometheus; if work is needed, treat it as your own work.',
              '[/SUBAGENT_VOICE_TURN]',
            ].join('\n'),
          }
          : {
            source: String(req.body?.source || 'subagent_chat').trim() || 'subagent_chat',
            clientMessageId,
            runtimeIdOverride: runtimeId,
            traceFrames: retainedStream.events,
            attachmentPreviews: req.body?.attachmentPreviews,
          },
    );
    if (!abortSignal.aborted) {
      sendSSE('final', { text: payload.result?.text || '' });
      sendSSE('done', {
        reply: payload.result?.text || '',
        thinking: payload.result?.thinking || '',
        historyEntry: payload.historyEntry,
        artifacts: payload.result?.artifacts,
        generatedImages: payload.result?.generatedImages,
        generatedVideos: payload.result?.generatedVideos,
        canvasFiles: payload.result?.canvasFiles,
        fileChanges: payload.result?.fileChanges,
        productCarousel: payload.result?.productCarousel,
        richArtifacts: payload.result?.richArtifacts,
        goalCompletionReport: payload.result?.goalCompletionReport,
      });
    }
  } catch (err: any) {
    if (!abortSignal.aborted) {
      sendSSE('error', { message: err.message || 'Unknown error' });
    }
  } finally {
    requestCompleted = true;
    finishLiveRuntime(runtimeId);
    finishSubagentChatStream(agentId, retainedStream.streamId);
    clearInterval(heartbeat);
    if (!res.destroyed && !res.writableEnded) res.end();
  }
});

// Returns the next N scheduled run times for an agent (based on its cronSchedule).
router.get('/api/agents/:id/workspace/notes', (req, res) => {
  try {
    const agent = getAgentById(req.params.id);
    if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });
    const workspacePath = resolveAgentWorkspace(agent);
    const notesDir = path.join(workspacePath, 'memory');
    if (!fs.existsSync(notesDir)) return res.json({ success: true, notes: '' });
    const candidates = fs
      .readdirSync(notesDir)
      .filter((f) => f.toLowerCase().endsWith('.md'))
      .sort()
      .reverse();
    const latest = candidates[0];
    if (!latest) return res.json({ success: true, notes: '' });
    const notes = fs.readFileSync(path.join(notesDir, latest), 'utf-8');
    res.json({ success: true, notes });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/agents/:id/next-runs', (req, res) => {
  try {
    const agentId = _sanitizeAgentId(req.params.id);
    const agent = getAgentById(agentId);
    if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });
    const count = Math.min(10, Math.max(1, Number(req.query.count) || 3));
    const cronExpr = String((agent as any).cronSchedule || '').trim();
    if (!cronExpr) return res.json({ success: true, nextRuns: [] });
    try {
      const { Cron } = require('croner');
      const job = new Cron(cronExpr, { paused: true, maxRuns: count });
      const runs: number[] = [];
      let next: Date | null = new Date();
      for (let i = 0; i < count; i++) {
        next = job.nextRun(next || undefined);
        if (!next) break;
        runs.push(next.getTime());
        next = new Date(next.getTime() + 1000); // advance 1s past that time
      }
      job.stop();
      return res.json({ success: true, nextRuns: runs });
    } catch {
      return res.json({ success: true, nextRuns: [] });
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/agent-profile-packs/preview', (req, res) => {
  try {
    const packPath = String(req.body?.path || req.body?.packPath || '').trim();
    const preview = previewAgentProfilePack(packPath, getConfig().getWorkspacePath(), _skillsManager?.getSkillsDir?.());
    res.json({ success: true, preview });
  } catch (err: any) {
    res.status(400).json({ success: false, error: String(err?.message || err) });
  }
});

router.post('/api/agent-profile-packs/install', (req, res) => {
  try {
    const packPath = String(req.body?.path || req.body?.packPath || '').trim();
    const overwrite = req.body?.overwrite !== false;
    const result = installAgentProfilePack({
      packPath,
      workspacePath: getConfig().getWorkspacePath(),
      skillsDir: _skillsManager?.getSkillsDir?.(),
      overwrite,
    });
    const cm = getConfig();
    const current = cm.getConfig() as any;
    const explicitAgents = Array.isArray(current.agents) ? current.agents : [];
    const idx = explicitAgents.findIndex((a: any) => _sanitizeAgentId(a.id) === result.agent.id);
    const next = idx >= 0
      ? explicitAgents.map((a: any, i: number) => (i === idx ? { ...a, ...result.agent } : a))
      : [...explicitAgents, result.agent];
    const finalAgents = _normalizeAgentsForSave(next);
    cm.updateConfig({ agents: finalAgents } as any);
    _skillsManager?.scanSkills?.();
    broadcastWS({ type: 'agents_updated', source: 'agent_profile_pack_import', agentId: result.agent.id });
    res.json({ success: true, agent: finalAgents.find((a: any) => a.id === result.agent.id) || result.agent, preview: result.preview, installRecordPath: result.installRecordPath });
  } catch (err: any) {
    res.status(400).json({ success: false, error: String(err?.message || err) });
  }
});

router.delete('/api/agent-profile-packs/:agentId', (req, res) => {
  try {
    const targetId = _sanitizeAgentId(req.params.agentId);
    if (!targetId) return res.status(400).json({ success: false, error: 'Invalid agent id' });
    if (req.body?.confirm !== true) return res.status(400).json({ success: false, error: 'confirm:true is required' });
    const cm = getConfig();
    const current = cm.getConfig() as any;
    const explicitAgents = Array.isArray(current.agents) ? current.agents : [];
    const target = explicitAgents.find((a: any) => _sanitizeAgentId(a.id) === targetId);
    if (!target) return res.status(404).json({ success: false, error: `Agent "${targetId}" not found in config` });
    if (!isMarketplaceImportedAgent(target)) return res.status(403).json({ success: false, error: `Agent "${targetId}" is not a marketplace-imported profile pack.` });
    const workspace = resolveAgentWorkspaceSafe(target);
    const workspaceRoot = path.resolve(getConfig().getWorkspacePath());
    const resolvedWorkspace = path.resolve(workspace);
    const rel = path.relative(workspaceRoot, resolvedWorkspace);
    const canRemoveWorkspace = !rel.startsWith('..') && !path.isAbsolute(rel) && rel.replace(/\\/g, '/').includes('.prometheus/subagents/');
    const finalAgents = _normalizeAgentsForSave(explicitAgents.filter((a: any) => _sanitizeAgentId(a.id) !== targetId));
    cm.updateConfig({ agents: finalAgents } as any);
    if (canRemoveWorkspace && fs.existsSync(resolvedWorkspace)) fs.rmSync(resolvedWorkspace, { recursive: true, force: true });
    broadcastWS({ type: 'agents_updated', source: 'agent_profile_pack_uninstall', agentId: targetId });
    res.json({ success: true, agentId: targetId, removedWorkspace: canRemoveWorkspace ? resolvedWorkspace : null });
  } catch (err: any) {
    res.status(400).json({ success: false, error: String(err?.message || err) });
  }
});

router.post('/api/agents', (req, res) => {
  const incoming = req.body?.agent || req.body || {};
  const normalized = normalizeAgentDefinition(incoming);
  if (!normalized.id) {
    res.status(400).json({ success: false, error: 'agent.id is required' });
    return;
  }
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const explicitAgents = Array.isArray(current.agents) ? current.agents : [];
  const idx = explicitAgents.findIndex((a: any) => _sanitizeAgentId(a.id) === normalized.id);
  const next = idx >= 0
    ? explicitAgents.map((a: any, i: number) => (i === idx ? { ...a, ...normalized } : a))
    : [...explicitAgents, normalized];
  const finalAgents = _normalizeAgentsForSave(next);
  cm.updateConfig({ agents: finalAgents } as any);
  const saved = finalAgents.find(a => a.id === normalized.id);
  if (saved) ensureAgentWorkspace(saved as any);
  // Check if a team should be suggested after adding this agent
  const suggestion = checkForTeamSuggestion(normalized.id);
  if (suggestion) {
    broadcastWS({ type: 'team_suggestion', suggestion });
  }
  res.json({ success: true, agent: saved || normalized, created: idx < 0 });
});

router.put('/api/agents/:id', (req, res) => {
  const targetId = _sanitizeAgentId(req.params.id);
  if (!targetId) {
    res.status(400).json({ success: false, error: 'Invalid agent id' });
    return;
  }
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const explicitAgents = Array.isArray(current.agents) ? current.agents : [];
  const idx = explicitAgents.findIndex((a: any) => _sanitizeAgentId(a.id) === targetId);
  if (idx < 0) {
    res.status(404).json({ success: false, error: `Agent "${targetId}" not found in config` });
    return;
  }
  const merged = normalizeAgentDefinition({ ...explicitAgents[idx], ...(req.body?.agent || req.body || {}), id: targetId }, targetId);
  const next = explicitAgents.map((a: any, i: number) => (i === idx ? merged : a));
  const finalAgents = _normalizeAgentsForSave(next);
  cm.updateConfig({ agents: finalAgents } as any);
  ensureAgentWorkspace(merged as any);
  res.json({ success: true, agent: merged });
});

router.delete('/api/agents/:id', async (req, res) => {
  const targetId = _sanitizeAgentId(req.params.id);
  let result;
  try {
    result = await deleteAgentCompletely({ agentId: targetId, cronScheduler: _cronScheduler, broadcastTeamEvent });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
    return;
  }
  if (!result.success) {
    const status = targetId === 'main' ? 403 : (String(result.error || '').includes('not found') ? 404 : 400);
    res.status(status).json(result);
    return;
  }
  res.json(result);
});

// Helper: resolve the correct workspace for an agent, preferring the registered
// workspace field. Standalone agents live in workspace/.prometheus/subagents/<id>;
// team agents live in workspace/teams/<teamId>/subagents/<id>.
function resolveAgentWorkspaceSafe(agent: any): string {
  if (agent.workspace) return agent.workspace;
  // Fallback: check workspace/.prometheus/subagents/<id> for standalone agents.
  const subagentPath = path.join(getConfig().getWorkspacePath(), '.prometheus', 'subagents', agent.id);
  if (fs.existsSync(subagentPath)) return subagentPath;
  // Final fallback: standard ensureAgentWorkspace path
  return ensureAgentWorkspace(agent);
}

const AGENT_WORKSPACE_MAX_FILE_BYTES = 4 * 1024 * 1024;

function agentWorkspaceMimeHint(name: string): string {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (ext === '.json') return 'json';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (ext === '.csv') return 'csv';
  if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext)) return 'javascript';
  if (['.html', '.htm', '.xml', '.svg'].includes(ext)) return 'markup';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico'].includes(ext)) return 'image';
  if (['.txt', '.log', '.yaml', '.yml', '.css', '.scss', '.py', '.sh'].includes(ext)) return 'text';
  return 'binary';
}

function listAgentWorkspaceEntries(root: string, current = root): any[] {
  if (!fs.existsSync(current)) return [];
  const entries: any[] = [];
  for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
    // Internal markers and hidden runtime state are not part of the user-facing
    // workspace tree. They remain available to the runtime on disk.
    if (dirent.name.startsWith('.')) continue;
    const absolutePath = path.join(current, dirent.name);
    const relativePath = path.relative(root, absolutePath).replace(/\\/g, '/');
    if (dirent.isDirectory()) {
      let modifiedAt = 0;
      try { modifiedAt = fs.statSync(absolutePath).mtimeMs; } catch {}
      entries.push({
        name: dirent.name,
        relativePath,
        modifiedAt,
        isDirectory: true,
        children: listAgentWorkspaceEntries(root, absolutePath),
      });
      continue;
    }
    if (!dirent.isFile()) continue;
    try {
      const stat = fs.statSync(absolutePath);
      entries.push({
        name: dirent.name,
        relativePath,
        size: stat.size,
        modifiedAt: stat.mtimeMs,
        createdAt: stat.birthtimeMs,
        mimeHint: agentWorkspaceMimeHint(dirent.name),
        isDirectory: false,
      });
    } catch {}
  }
  return entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' });
  });
}

function resolveAgentWorkspaceFileTarget(agent: any, requestedPath: string): { root: string; target: string; relativePath: string } {
  const root = path.resolve(resolveAgentWorkspaceSafe(agent));
  const normalized = String(requestedPath || '').replace(/\\/g, '/').trim();
  if (!normalized || normalized.includes('\0')) throw new Error('A workspace file path is required');
  const target = path.resolve(root, normalized);
  const relativePath = path.relative(root, target).replace(/\\/g, '/');
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    throw new Error('Workspace path escapes the agent workspace');
  }
  return { root, target, relativePath };
}

router.get('/api/agents/:id/workspace', (req, res) => {
  try {
    const agentId = _sanitizeAgentId(req.params.id);
    const agent = getAgentById(agentId);
    if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    const workspacePath = resolveAgentWorkspaceSafe(agent);
    const tree = listAgentWorkspaceEntries(workspacePath);
    const files = tree.flatMap(function flatten(entry: any): any[] {
      if (entry.isDirectory) return (entry.children || []).flatMap(flatten);
      return [entry];
    });
    res.json({ success: true, agentId, workspacePath, files, tree });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

router.get('/api/agents/:id/workspace/:filename', (req, res) => {
  try {
    const agentId = _sanitizeAgentId(req.params.id);
    const agent = getAgentById(agentId);
    if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    const requestedPath = String(req.query.relpath || req.params.filename || '').trim();
    const resolved = resolveAgentWorkspaceFileTarget(agent, requestedPath);
    if (!fs.existsSync(resolved.target) || !fs.statSync(resolved.target).isFile()) {
      return res.status(404).json({ success: false, error: 'Workspace file not found' });
    }
    const stat = fs.statSync(resolved.target);
    if (stat.size > AGENT_WORKSPACE_MAX_FILE_BYTES) {
      return res.status(413).json({ success: false, error: 'Workspace file is too large to open in the desktop viewer' });
    }
    res.json({ success: true, agentId, name: path.basename(resolved.target), relativePath: resolved.relativePath, content: fs.readFileSync(resolved.target, 'utf-8'), modifiedAt: stat.mtimeMs });
  } catch (err: any) {
    const message = err?.message || String(err);
    res.status(message.includes('escapes') || message.includes('required') ? 400 : 500).json({ success: false, error: message });
  }
});

router.post('/api/agents/:id/workspace/:filename', (req, res) => {
  try {
    const agentId = _sanitizeAgentId(req.params.id);
    const agent = getAgentById(agentId);
    if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    const requestedPath = String(req.body?.relpath || req.query.relpath || req.params.filename || '').trim();
    const content = String(req.body?.content ?? '');
    if (Buffer.byteLength(content, 'utf8') > AGENT_WORKSPACE_MAX_FILE_BYTES) {
      return res.status(413).json({ success: false, error: 'Workspace file is too large to save' });
    }
    const resolved = resolveAgentWorkspaceFileTarget(agent, requestedPath);
    fs.mkdirSync(path.dirname(resolved.target), { recursive: true });
    fs.writeFileSync(resolved.target, content, 'utf-8');
    res.json({ success: true, agentId, name: path.basename(resolved.target), relativePath: resolved.relativePath, modifiedAt: fs.statSync(resolved.target).mtimeMs });
  } catch (err: any) {
    const message = err?.message || String(err);
    res.status(message.includes('escapes') || message.includes('required') ? 400 : 500).json({ success: false, error: message });
  }
});

router.get('/api/agents/:id/agents-md', (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) {
    res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    return;
  }
  const workspace = resolveAgentWorkspaceSafe(agent);
  const prompt = readAgentPromptFile(workspace, { migrateLegacy: true });
  const filePath = prompt?.path || path.join(workspace, AGENT_PROMPT_FILENAME);
  const content = prompt?.content || '';
  res.json({ success: true, agentId, path: filePath, content });
});

router.put('/api/agents/:id/agents-md', (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) {
    res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    return;
  }
  const content = String(req.body?.content || '');
  const workspace = resolveAgentWorkspaceSafe(agent);
  const filePath = writeAgentPromptFile(workspace, content);
  res.json({ success: true, path: filePath });
});

// Heartbeat instructions file (always HEARTBEAT.md)
router.get('/api/agents/:id/heartbeat-md', (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  const workspace = resolveAgentWorkspaceSafe(agent);
  const heartbeatPath = path.join(workspace, 'HEARTBEAT.md');
  const filePath = heartbeatPath;
  const content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
  res.json({ success: true, agentId, path: filePath, content });
});

router.put('/api/agents/:id/heartbeat-md', (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  const content = String(req.body?.content || '');
  const workspace = resolveAgentWorkspaceSafe(agent);
  const heartbeatPath = path.join(workspace, 'HEARTBEAT.md');
  const filePath = heartbeatPath;
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
  res.json({ success: true, path: filePath });
});

const getAgentMd = (req: any, res: any) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  const workspace = resolveAgentWorkspaceSafe(agent);
  const resolved = readAgentPromptFile(workspace, { migrateLegacy: true });
  const filePath = resolved?.path || path.join(workspace, AGENT_PROMPT_FILENAME);
  const content = resolved?.content || '';
  res.json({ success: true, agentId, path: filePath, content });
};

const putAgentMd = (req: any, res: any) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  const content = String(req.body?.content || '');
  const workspace = resolveAgentWorkspaceSafe(agent);
  const filePath = writeAgentPromptFile(workspace, content);
  res.json({ success: true, path: filePath });
};

const getAgentMemoryMd = (req: any, res: any) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  // Always resolve from this agent's isolated workspace; never from the root
  // Prometheus workspace even when a request arrives through the mobile UI.
  const workspace = resolveAgentWorkspaceSafe(agent);
  const filePath = path.join(workspace, 'MEMORY.md');
  const exists = fs.existsSync(filePath);
  const content = exists ? fs.readFileSync(filePath, 'utf-8') : '';
  res.json({ success: true, agentId, path: filePath, exists, content });
};

// Canonical per-agent identity prompt API.
router.get('/api/agents/:id/agent-md', getAgentMd);
router.put('/api/agents/:id/agent-md', putAgentMd);
router.get('/api/agents/:id/memory-md', getAgentMemoryMd);
// Backward-compatible aliases for older desktop/mobile clients.
router.get('/api/agents/:id/system-prompt-md', getAgentMd);
router.put('/api/agents/:id/system-prompt-md', putAgentMd);

// GET /api/agents/:id/subagent-config — read src_read_access + can_propose from workspace config.json
router.get('/api/agents/:id/subagent-config', (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  const workspace = resolveAgentWorkspaceSafe(agent);
  const cfgPath = path.join(workspace, 'config.json');
  let config: any = {};
  try { if (fs.existsSync(cfgPath)) config = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')); } catch {}
  res.json({ success: true, src_read_access: config.src_read_access === true, can_propose: config.can_propose === true });
});

// PUT /api/agents/:id/subagent-config — write src_read_access + can_propose to workspace config.json
router.put('/api/agents/:id/subagent-config', (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) return res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
  const workspace = resolveAgentWorkspaceSafe(agent);
  fs.mkdirSync(workspace, { recursive: true });
  const cfgPath = path.join(workspace, 'config.json');
  let existing: any = {};
  try { if (fs.existsSync(cfgPath)) existing = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')); } catch {}
  const updated = {
    ...existing,
    src_read_access: req.body?.src_read_access === true,
    can_propose: req.body?.can_propose === true,
  };
  fs.writeFileSync(cfgPath, JSON.stringify(updated, null, 2), 'utf-8');
  res.json({ success: true, config: updated });
});

// ─── Agent Context References ────────────────────────────────────────────────

function loadAgentContextRefs(workspace: string): any[] {
  const p = path.join(workspace, 'context-refs.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')).refs || []; } catch { return []; }
}

function saveAgentContextRefs(workspace: string, refs: any[]): void {
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'context-refs.json'), JSON.stringify({ refs }, null, 2), 'utf-8');
}

function buildAttachedSkillsContext(agent: any): string {
  const skillIds: string[] = Array.isArray(agent?.skillIds)
    ? Array.from(new Set(agent.skillIds.map((s: any) => String(s || '').trim()).filter(Boolean))) as string[]
    : [];
  if (!skillIds.length) return '';
  _skillsManager?.scanSkillsIfStale?.();
  const skills = skillIds.map((id) => _skillsManager?.get?.(id)).filter(Boolean) as any[];
  const knownIds = new Set(skills.map((skill) => skill.id));
  const missing = skillIds.filter((id) => !knownIds.has(id));
  const lines = [
    '[ATTACHED SKILLS]',
    'This subagent has skill playbooks attached by the user. Before acting, call skill_read for each relevant attached skill ID and follow the loaded instructions.',
    ...skills.map((skill) => {
      const triggerPreview = Array.isArray(skill.triggers) && skill.triggers.length ? ` [triggers: ${skill.triggers.slice(0, 6).join(', ')}]` : '';
      return `- ${skill.id}${triggerPreview} - ${String(skill.description || skill.name || '').slice(0, 180)}`;
    }),
    ...missing.map((id) => `- ${id} - attached but not found in the current skill registry`),
  ];
  return `${lines.join('\n')}\n`;
}

router.get('/api/agents/:id/context-refs', (req, res) => {
  const agent = getAgentById(_sanitizeAgentId(req.params.id));
  if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });
  const workspace = resolveAgentWorkspaceSafe(agent);
  res.json({ success: true, refs: loadAgentContextRefs(workspace) });
});

router.post('/api/agents/:id/context-refs', (req, res) => {
  const agent = getAgentById(_sanitizeAgentId(req.params.id));
  if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });
  const title = String(req.body?.title || '').trim();
  const content = String(req.body?.content || '').trim();
  if (!title || !content) return res.status(400).json({ success: false, error: 'title and content are required' });
  const workspace = resolveAgentWorkspaceSafe(agent);
  const refs = loadAgentContextRefs(workspace);
  const ref = { id: `ref_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,6)}`, title, content, createdAt: Date.now(), updatedAt: Date.now() };
  refs.push(ref);
  saveAgentContextRefs(workspace, refs);
  res.json({ success: true, ref });
});

router.put('/api/agents/:id/context-refs/:refId', (req, res) => {
  const agent = getAgentById(_sanitizeAgentId(req.params.id));
  if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });
  const workspace = resolveAgentWorkspaceSafe(agent);
  const refs = loadAgentContextRefs(workspace);
  const idx = refs.findIndex(r => r.id === req.params.refId);
  if (idx < 0) return res.status(404).json({ success: false, error: 'Ref not found' });
  if (req.body?.title !== undefined) refs[idx].title = String(req.body.title).trim();
  if (req.body?.content !== undefined) refs[idx].content = String(req.body.content).trim();
  refs[idx].updatedAt = Date.now();
  saveAgentContextRefs(workspace, refs);
  res.json({ success: true, ref: refs[idx] });
});

router.delete('/api/agents/:id/context-refs/:refId', (req, res) => {
  const agent = getAgentById(_sanitizeAgentId(req.params.id));
  if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });
  const workspace = resolveAgentWorkspaceSafe(agent);
  const refs = loadAgentContextRefs(workspace);
  const filtered = refs.filter(r => r.id !== req.params.refId);
  if (filtered.length === refs.length) return res.status(404).json({ success: false, error: 'Ref not found' });
  saveAgentContextRefs(workspace, filtered);
  res.json({ success: true });
});

// POST /api/agents/:id/context-files — upload a file to the agent's context-files dir
// Body: { filename, content (text or base64), encoding?: 'base64'|'text', title? }
router.post('/api/agents/:id/context-files', (req, res) => {
  const agent = getAgentById(_sanitizeAgentId(req.params.id));
  if (!agent) return res.status(404).json({ success: false, error: 'Agent not found' });
  const rawFilename = String(req.body?.filename || '').trim();
  if (!rawFilename) return res.status(400).json({ success: false, error: 'filename is required' });
  const safeFilename = path.basename(rawFilename).replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 120);
  const content = String(req.body?.content || '');
  const encoding = String(req.body?.encoding || 'text');
  const title = String(req.body?.title || safeFilename).trim().slice(0, 120);
  const workspace = resolveAgentWorkspaceSafe(agent);
  const filesDir = path.join(workspace, 'context-files');
  fs.mkdirSync(filesDir, { recursive: true });
  const filePath = path.join(filesDir, safeFilename);
  if (encoding === 'base64') {
    fs.writeFileSync(filePath, Buffer.from(content, 'base64'));
  } else {
    fs.writeFileSync(filePath, content, 'utf-8');
  }
  // Add a context ref pointing to this file
  const refs = loadAgentContextRefs(workspace);
  const relPath = `context-files/${safeFilename}`;
  const ref = {
    id: `ref_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,6)}`,
    title,
    content: `File uploaded for context: ${relPath}\nRead this file before performing tasks that may relate to its content.`,
    filePath: relPath,
    isFile: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  refs.push(ref);
  saveAgentContextRefs(workspace, refs);
  res.json({ success: true, ref, filePath: relPath });
});

router.post('/api/agents/:id/spawn', async (req, res) => {
  const agentId = _sanitizeAgentId(req.params.id);
  const agent = getAgentById(agentId);
  if (!agent) {
    res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    return;
  }
  const task = String(req.body?.task || '').trim();
  if (!task) {
    res.status(400).json({ success: false, error: 'task is required' });
    return;
  }
  // Inject context refs and attached skills into the context block
  const workspace = resolveAgentWorkspaceSafe(agent);
  const refs = loadAgentContextRefs(workspace);
  let contextRefsBlock = '';
  if (refs.length > 0) {
    const lines = refs.map(r => `- **${r.title}**: ${r.content}`).join('\n');
    contextRefsBlock = `[CONTEXT REFERENCES]\n${lines}\n`;
  }
  const attachedSkillsBlock = buildAttachedSkillsContext(agent);
  const rawContext = req.body?.context !== undefined ? String(req.body.context) : undefined;
  const context = contextRefsBlock || attachedSkillsBlock
    ? [contextRefsBlock, attachedSkillsBlock, rawContext].filter(Boolean).join('\n\n')
    : rawContext;
  const timeoutRaw = req.body?.timeoutMs;
  const timeoutMs = Number.isFinite(Number(timeoutRaw)) && Number(timeoutRaw) > 0
    ? Math.floor(Number(timeoutRaw))
    : 120000;
  const { historyEntry, ...result } = await runAgentTaskOnce({
    agentId,
    task,
    context,
    timeoutMs,
    source: 'agent_run_task',
  });
  res.json({ success: result.success, result, historyEntry });
});

// ─── Piece 5: dispatch_to_agent Webhook ───────────────────────────────────────────
// POST /api/dispatch  — route a task to a named agent from external systems
router.post('/api/dispatch', async (req: any, res: any) => {
  const agentId = String(req.body?.agent_id || req.body?.agentId || '').trim();
  const message = String(req.body?.message || req.body?.task || '').trim();
  const context = req.body?.context !== undefined ? String(req.body.context) : undefined;

  if (!agentId) {
    return res.status(400).json({ success: false, error: 'agent_id is required' });
  }
  if (!message) {
    return res.status(400).json({ success: false, error: 'message (or task) is required' });
  }

  try {
    const result = await _dispatchToAgent(agentId, message, context, 'webhook');
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
