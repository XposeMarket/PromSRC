import express from 'express';
import { getConfig } from '../../config/config.js';
import { buildCodexCloudflareHeaders, getValidToken, loadTokens, refreshTokens } from '../../auth/openai-oauth.js';
import { buildSystemPrompt, loadSkills } from '../../config/soul-loader.js';
import { loadVoiceAgentMemory } from '../prompt-context.js';
import { getCodexRealtimeBridge } from '../realtime/codex-app-server-bridge.js';
import { classifyCodexRealtimeStartError } from '../realtime/codex-realtime-errors.js';
import { budgetRealtimeInstructions, REALTIME_AGENT_INSTRUCTIONS_MAX } from './chat/voice/realtime.js';

export const router = express.Router();

const DEFAULT_REALTIME_MODEL = 'gpt-realtime';
const DEFAULT_REALTIME_VOICE = 'marin';
const DEFAULT_REALTIME_TRANSCRIPTION_MODEL = 'gpt-4o-transcribe';
const REALTIME_CLIENT_SECRETS_ENDPOINT = 'https://api.openai.com/v1/realtime/client_secrets';
const REALTIME_INSTRUCTIONS_MAX_CHARS = Number(process.env.OPENAI_REALTIME_INSTRUCTIONS_MAX_CHARS || 18000);
const REALTIME_CONTEXT_PACK_CACHE_TTL_MS = Math.max(5_000, Number(process.env.OPENAI_REALTIME_CONTEXT_PACK_CACHE_TTL_MS || 60_000) || 60_000);
let realtimeContextPackCache: { instructions: string; builtAt: number; workspacePath: string } | null = null;

type RealtimeAuthMode = 'auto' | 'codex_oauth' | 'api_key';

function getRealtimeAuthMode(): RealtimeAuthMode {
  const mode = String(process.env.PROMETHEUS_OPENAI_REALTIME_AUTH_MODE || 'auto').trim().toLowerCase();
  if (mode === 'codex_oauth' || mode === 'api_key') return mode;
  return 'auto';
}

function resolveRealtimeSecret(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (raw.startsWith('env:')) return String(process.env[raw.slice(4)] || '').trim();
  return String(getConfig().resolveSecret(raw) || '').trim();
}

function getRealtimeApiKey(): string {
  const cfg = getConfig().getConfig() as any;
  const providers = cfg?.llm?.providers && typeof cfg.llm.providers === 'object' ? cfg.llm.providers : {};
  const openAiProviderKey = typeof providers?.openai?.api_key === 'string'
    ? resolveRealtimeSecret(providers.openai.api_key)
    : '';
  return String(
    process.env.OPENAI_REALTIME_API_KEY
    || process.env.OPENAI_API_KEY
    || process.env.VOICE_TOOLS_OPENAI_KEY
    || openAiProviderKey
    || ''
  ).trim();
}

import { channelTools, chatVoiceEnabled } from './chat/voice/chat-work';

// Codex dynamic tools are fixed for the life of the call and capped at 96.
// The gateway (prometheus_tools) and category tools must survive the cap or
// Codex voice loses its path to every other Prometheus tool.
const CODEX_BRIDGE_PRIORITY_TOOLS = ['prometheus_tools', 'request_tool_category', 'tool_search', 'tool_call', 'voice_thread_ops'];
const CODEX_BRIDGE_MAX_TOOLS = 96;

function sanitizeCodexBridgeDynamicTools(value: unknown): any[] {
  if (!Array.isArray(value)) return [];
  const tools: any[] = [];
  const seen = new Set<string>();
  const rawName = (raw: any) => String(raw?.name || raw?.function?.name || '').trim();
  const priority = (raw: any) => {
    const index = CODEX_BRIDGE_PRIORITY_TOOLS.indexOf(rawName(raw));
    return index < 0 ? CODEX_BRIDGE_PRIORITY_TOOLS.length : index;
  };
  const ordered = value.map((raw, index) => ({ raw, index }))
    .sort((a, b) => priority(a.raw) - priority(b.raw) || a.index - b.index)
    .map((entry) => entry.raw);
  for (const raw of ordered) {
    if (tools.length >= CODEX_BRIDGE_MAX_TOOLS) break;
    if (!raw || typeof raw !== 'object') continue;
    const name = String((raw as any).name || (raw as any).function?.name || '').trim();
    if (chatVoiceEnabled && !channelTools.has(name)) continue;
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    const description = String((raw as any).description || (raw as any).function?.description || '').trim().slice(0, 8000);
    const candidateSchema = (raw as any).inputSchema
      || (raw as any).parameters
      || (raw as any).function?.parameters;
    const inputSchema = candidateSchema && typeof candidateSchema === 'object' && !Array.isArray(candidateSchema)
      ? candidateSchema
      : { type: 'object', properties: {}, additionalProperties: true };
    tools.push({
      type: 'function',
      name,
      description,
      inputSchema,
    });
  }
  return tools;
}

function getConfigDir(): string {
  return getConfig().getConfigDir();
}

type RealtimeAuthCandidate = {
  token: string;
  auth: 'api_key' | 'openai_codex_oauth_api_key' | 'openai_codex_oauth';
};

function getJwtExpiryMs(token: string): number {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return 0;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
    const exp = Number(payload?.exp || 0);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function loadRealtimeOpenAiCodexTokens() {
  const configDir = getConfigDir();
  let tokens = loadTokens(configDir);
  if (!tokens) return null;
  const hasApiKey = !!String(tokens.api_key || '').trim();
  const idTokenExpiryMs = getJwtExpiryMs(String(tokens.id_token || ''));
  const idTokenExpired = !idTokenExpiryMs || Date.now() > idTokenExpiryMs - 60_000;
  if (!hasApiKey && idTokenExpired) {
    try {
      tokens = await refreshTokens(configDir);
      console.log('[realtime] refreshed Codex OAuth for realtime auth', {
        hasExchangedApiKey: !!String(tokens?.api_key || '').trim(),
      });
    } catch (err: any) {
      console.warn('[realtime] Codex OAuth refresh for realtime auth failed', {
        message: String(err?.message || err || ''),
      });
    }
  }
  return loadTokens(configDir) || tokens;
}

function hasOpenAICodexOAuth(): boolean {
  return loadTokens(getConfigDir()) !== null;
}

async function getRealtimeAuthCandidates(): Promise<RealtimeAuthCandidate[]> {
  const candidates: RealtimeAuthCandidate[] = [];
  const seen = new Set<string>();
  const push = (token: string, auth: RealtimeAuthCandidate['auth']) => {
    const value = String(token || '').trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    candidates.push({ token: value, auth });
  };
  const apiKey = getRealtimeApiKey();
  push(apiKey, 'api_key');

  if (hasOpenAICodexOAuth()) {
    try {
      const tokens = await loadRealtimeOpenAiCodexTokens();
      push(String(tokens?.api_key || '').trim(), 'openai_codex_oauth_api_key');
      const token = await getValidToken(getConfigDir());
      push(token, 'openai_codex_oauth');
    } catch {
      // Status/client-secret responses below will report that no usable auth was found.
    }
  }

  return candidates;
}

function sanitizeRealtimeModel(value: unknown): string {
  const model = String(value || process.env.OPENAI_REALTIME_MODEL || DEFAULT_REALTIME_MODEL).trim();
  return /^[a-zA-Z0-9._:-]+$/.test(model) ? model : DEFAULT_REALTIME_MODEL;
}

function sanitizeRealtimeVoice(value: unknown): string {
  const voice = String(value || process.env.OPENAI_REALTIME_VOICE || DEFAULT_REALTIME_VOICE).trim();
  return /^[a-zA-Z0-9._:-]+$/.test(voice) ? voice : DEFAULT_REALTIME_VOICE;
}

function sanitizeRealtimeSpeed(value: unknown): number {
  const speed = Number(value || process.env.OPENAI_REALTIME_SPEED || 1);
  if (!Number.isFinite(speed)) return 1;
  return Math.max(0.25, Math.min(1.5, Math.round(speed * 100) / 100));
}

function sanitizeRealtimeTranscriptionModel(value: unknown): string {
  const model = String(value || process.env.OPENAI_REALTIME_TRANSCRIPTION_MODEL || DEFAULT_REALTIME_TRANSCRIPTION_MODEL).trim();
  return /^[a-zA-Z0-9._:-]+$/.test(model) ? model : DEFAULT_REALTIME_TRANSCRIPTION_MODEL;
}

function sanitizeRealtimeLanguage(value: unknown): string {
  const language = String(value || process.env.OPENAI_REALTIME_TRANSCRIPTION_LANGUAGE || '').trim().toLowerCase();
  return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(language) ? language : '';
}

function clampText(text: string, maxChars: number): string {
  const value = String(text || '').trim();
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (!value || !limit) return '';
  if (value.length <= limit) return value;
  return `${value.slice(0, Math.max(0, limit - 18)).trimEnd()}\n...[truncated]`;
}

// Client-supplied instructions come from the voice bootstrap, which already
// budgets them to REALTIME_AGENT_INSTRUCTIONS_MAX. Use the same section-aware
// budget here: a smaller head-only clamp cut the prompt in half and dropped
// tool routing, conversation continuity and the current time.
function sanitizeRealtimeInstructions(value: unknown): string {
  return budgetRealtimeInstructions(String(value || ''), REALTIME_AGENT_INSTRUCTIONS_MAX);
}

function buildSkillCatalogDigest(maxChars = 4500): string {
  const skills = loadSkills();
  if (!skills.length) return 'No reusable skills are currently installed.';
  const lines = skills.slice(0, 80).map((skill) => {
    const bits = [
      `- ${skill.slug}${skill.name && skill.name !== skill.slug ? ` (${skill.name})` : ''}`,
      skill.description ? `: ${String(skill.description).replace(/\s+/g, ' ').trim()}` : '',
      Array.isArray(skill.triggers) && skill.triggers.length ? ` Triggers: ${skill.triggers.slice(0, 5).join(', ')}.` : '',
      skill.riskLevel ? ` Risk: ${skill.riskLevel}.` : '',
    ];
    return bits.join('');
  });
  const suffix = skills.length > 80 ? `\n- ...and ${skills.length - 80} more skill(s).` : '';
  return clampText(`${lines.join('\n')}${suffix}`, maxChars);
}

function buildRealtimeContextPack(): string {
  const cfg = getConfig();
  const workspacePath = cfg.getWorkspacePath();
  const now = Date.now();
  if (
    realtimeContextPackCache
    && realtimeContextPackCache.workspacePath === workspacePath
    && now - realtimeContextPackCache.builtAt < REALTIME_CONTEXT_PACK_CACHE_TTL_MS
  ) {
    return realtimeContextPackCache.instructions;
  }
  const canonicalRuntime = buildSystemPrompt({
    workspacePath,
    promptMode: 'full',
    includeSoul: true,
    includeMemory: true,
  });
  const voiceAgentMemory = loadVoiceAgentMemory(workspacePath);

  const bridgeContract = [
    '## Realtime Authority Boundary',
    'You are Prometheus in live Realtime voice form. You may know Prometheus context deeply and speak with Prometheus identity, but you are not the executor.',
    'Treat the context below as read-only orientation. Do not claim you directly edited files, ran commands, used browser/computer tools, saved memory, or completed work unless the Prometheus worker reports it.',
    'For real work, route the user request to the Prometheus worker. The worker owns tools, skills, filesystem/browser/computer control, approvals, memory writes, and final execution decisions.',
    'You may directly handle voice-channel control: wake/silent mode, status questions, stopping current speech, and interrupts.',
    'If the user asks for a skill, memory action, file edit, coding task, browser action, app control, or anything requiring tools, package the request for Prometheus rather than performing it yourself.',
    'When speaking progress aloud, be selective: milestones, blockers, approvals, completion, and user-requested status only. Do not narrate every low-level tool call.',
  ].join('\n');

  const voicePresenceRules = [
    '## Realtime Presence Rules',
    '- Silent wake gate means: keep listening internally, suppress transcript display, suppress sendChat, and suppress voice replies until the wake phrase is heard.',
    '- If the user says "do not respond until I say X", remember X as the wake phrase for this Realtime session.',
    '- If the user asks "what are you doing?" or "status", answer from current worker/process status when available.',
    '- If the user says "stop" or "cancel that", interrupt the active worker only when the intent is cancellation; otherwise stop speaking only.',
    '- Preserve Prometheus tone: warm, direct, technically sharp, playful when natural, and deeply aligned with the user.',
  ].join('\n');

  const instructions = [
    '# Prometheus Realtime Context Pack',
    bridgeContract,
    voicePresenceRules,
    voiceAgentMemory ? '## Voice Agent Memory' : '',
    voiceAgentMemory,
    '## Canonical Prometheus Runtime Context',
    clampText(canonicalRuntime, 10000),
    '## Skill Catalog Digest',
    buildSkillCatalogDigest(),
    '## Current Project',
    `Workspace: ${workspacePath}`,
  ].filter(Boolean).join('\n\n---\n\n');
  realtimeContextPackCache = { instructions, builtAt: now, workspacePath };
  return instructions;
}

router.get('/api/realtime/status', async (_req, res) => {
  const hasApiKey = !!getRealtimeApiKey();
  const hasOAuth = hasOpenAICodexOAuth();
  const authMode = getRealtimeAuthMode();
  const codexBridge = authMode === 'api_key'
    ? { available: false, error: 'Disabled by PROMETHEUS_OPENAI_REALTIME_AUTH_MODE=api_key.' }
    : await getCodexRealtimeBridge().status();
  const useCodexBridge = codexBridge.available && authMode !== 'api_key';
  const allowPublicRealtime = authMode !== 'codex_oauth';
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    success: true,
    configured: useCodexBridge || (allowPublicRealtime && (hasApiKey || hasOAuth)),
    model: sanitizeRealtimeModel(undefined),
    voice: sanitizeRealtimeVoice(undefined),
    auth: useCodexBridge
      ? 'chatgpt_oauth_app_server'
      : (allowPublicRealtime ? (hasApiKey ? 'api_key' : (hasOAuth ? 'openai_codex_oauth' : 'none')) : 'none'),
    transport: useCodexBridge || authMode === 'codex_oauth' ? 'codex_app_server' : 'openai_public_realtime',
    authMode,
    oauthConfigured: hasOAuth,
    apiKeyConfigured: hasApiKey,
    codexBridgeAvailable: codexBridge.available,
    codexBridgeAccountType: codexBridge.accountType,
    codexBridgePlanType: codexBridge.planType,
    codexBridgeRuntimeVersion: codexBridge.runtimeVersion,
    codexBridgeVoices: codexBridge.voices,
    codexBridgeRealtimeVersion: codexBridge.realtimeVersion,
    codexBridgeVoiceVersion: codexBridge.voiceVersion,
    codexBridgeActiveVoices: codexBridge.activeVoices,
    codexBridgeDefaultVoice: codexBridge.defaultVoice,
    codexBridgeRealtimeModel: codexBridge.realtimeModel,
    codexBridgeRealtimeModelCandidates: codexBridge.realtimeModelCandidates,
    codexBridgeError: codexBridge.error,
  });
});

router.get('/api/realtime/context-pack', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const instructions = buildRealtimeContextPack();
    res.json({
      success: true,
      instructions,
      length: instructions.length,
      maxChars: Math.max(2000, REALTIME_INSTRUCTIONS_MAX_CHARS),
    });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: `Could not build Realtime context pack: ${err?.message || err}`,
    });
  }
});

router.post('/api/realtime/codex-bridge/call', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (getRealtimeAuthMode() === 'api_key') {
    res.status(409).json({
      success: false,
      auth: 'none',
      error: 'The Codex OAuth realtime bridge is disabled by PROMETHEUS_OPENAI_REALTIME_AUTH_MODE=api_key.',
    });
    return;
  }

  let sdp = String(req.body?.sdp || '');
  if (!sdp.endsWith('\r\n')) sdp = `${sdp.replace(/\s+$/g, '')}\r\n`;
  if (!sdp.startsWith('v=') || !/\r?\nm=audio\s/i.test(sdp)) {
    res.status(400).json({
      success: false,
      auth: 'none',
      error: `Valid Realtime SDP audio offer is required. Received ${sdp.length} bytes.`,
    });
    return;
  }

  try {
    const prompt = sanitizeRealtimeInstructions(req.body?.instructions) || buildRealtimeContextPack();
    const result = await getCodexRealtimeBridge().startRealtimeSession({
      sdp,
      prompt,
      voice: sanitizeRealtimeVoice(req.body?.voice),
      cwd: getConfig().getWorkspacePath(),
      ownerSessionId: String(req.body?.ownerSessionId || '').trim(),
      tools: sanitizeCodexBridgeDynamicTools(req.body?.tools),
    });
    res.json({
      success: true,
      auth: 'chatgpt_oauth_app_server',
      transport: 'codex_app_server',
      ...result,
    });
  } catch (err: any) {
    const presentation = classifyCodexRealtimeStartError(err);
    res.status(502).json({
      success: false,
      auth: 'chatgpt_oauth_app_server',
      transport: 'codex_app_server',
      ...presentation,
    });
  }
});

router.post('/api/realtime/codex-bridge/tool-output', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const sessionId = String(req.body?.sessionId || '').trim();
  const requestId = String(req.body?.requestId || '').trim();
  if (!sessionId || !requestId) {
    res.status(400).json({ success: false, error: 'sessionId and requestId are required.' });
    return;
  }
  const accepted = await getCodexRealtimeBridge().submitDynamicToolOutput({
    sessionId,
    requestId,
    output: String(req.body?.output || ''),
    success: req.body?.success !== false,
    previewDataUrl: String(req.body?.previewDataUrl || ''),
  });
  if (!accepted) {
    res.status(404).json({ success: false, error: 'The Codex realtime tool request is no longer active.' });
    return;
  }
  res.json({ success: true });
});

// AVAS v3 does not expose the public Realtime response-create commands on the
// browser data channel.  Use the app-server's realtime speech append operation
// to return a managed-thread completion through the original voice session.
router.post('/api/realtime/codex-bridge/speak', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const sessionId = String(req.body?.sessionId || '').trim();
  const text = clampText(String(req.body?.text || ''), 8_000);
  if (!sessionId || !text) {
    res.status(400).json({ success: false, error: 'sessionId and speakable text are required.' });
    return;
  }
  try {
    const accepted = await getCodexRealtimeBridge().appendRealtimeSpeech(sessionId, text);
    if (!accepted) {
      res.status(404).json({ success: false, error: 'The Codex realtime session is no longer active.' });
      return;
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(502).json({ success: false, error: String(err?.message || err) });
  }
});

// AVAS v3 owns its thread and does not accept public Realtime
// conversation.item.create/response.create browser commands.  Mobile Voice
// Room uses this narrowly-scoped endpoint after it has started a *new* bridge
// session for the addressed agent, so the spoken turn reaches that agent's
// own prompt, tools, workspace and durable history.
router.post('/api/realtime/codex-bridge/append-text', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const sessionId = String(req.body?.sessionId || '').trim();
  const text = clampText(String(req.body?.text || ''), 16_000);
  if (!sessionId || !text) {
    res.status(400).json({ success: false, error: 'sessionId and text are required.' });
    return;
  }
  try {
    const accepted = await getCodexRealtimeBridge().appendRealtimeText(sessionId, text);
    if (!accepted) {
      res.status(404).json({ success: false, error: 'The Codex realtime session is no longer active.' });
      return;
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(502).json({ success: false, error: String(err?.message || err) });
  }
});

router.post('/api/realtime/codex-bridge/rebind-owner', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const sessionId = String(req.body?.sessionId || '').trim();
  const ownerSessionId = String(req.body?.ownerSessionId || '').trim();
  if (!sessionId || !ownerSessionId) {
    res.status(400).json({ success: false, error: 'sessionId and ownerSessionId are required.' });
    return;
  }
  const rebound = getCodexRealtimeBridge().rebindRealtimeSessionOwner(sessionId, ownerSessionId);
  if (!rebound) {
    res.status(404).json({ success: false, error: 'The Codex realtime session is no longer active.' });
    return;
  }
  res.json({ success: true, rebound: true });
});

router.post('/api/realtime/codex-bridge/stop', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const sessionId = String(req.body?.sessionId || '').trim();
  if (!sessionId) {
    res.status(400).json({ success: false, error: 'sessionId is required.' });
    return;
  }
  const stopped = await getCodexRealtimeBridge().stopRealtimeSession(sessionId);
  res.json({ success: true, stopped });
});

// Connected sessions that do not poll events (Voice Room standby connections)
// send this so the bridge idle sweep does not treat them as abandoned.
router.post('/api/realtime/codex-bridge/keepalive', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const raw = Array.isArray(req.body?.sessionIds) ? req.body.sessionIds : [req.body?.sessionId];
  const sessionIds = raw.map((id: unknown) => String(id || '').trim()).filter(Boolean).slice(0, 32);
  if (!sessionIds.length) {
    res.status(400).json({ success: false, error: 'sessionIds is required.' });
    return;
  }
  res.json({ success: true, alive: getCodexRealtimeBridge().touchRealtimeSessions(sessionIds) });
});

// The ChatGPT OAuth AVAS transport exposes transcripts through app-server
// notifications, not reliably through the browser's WebRTC data channel. The
// UI polls this small per-session buffer to keep its visible chat in sync with
// the spoken conversation.
router.get('/api/realtime/codex-bridge/events', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const sessionId = String(req.query?.sessionId || '').trim();
  if (!sessionId) {
    res.status(400).json({ success: false, error: 'sessionId is required.' });
    return;
  }
  const afterId = Number(req.query?.afterId || 0);
  const bridge = getCodexRealtimeBridge();
  const events = await bridge.waitForRealtimeEvents(sessionId, afterId);
  res.json({
    success: true,
    // True once the bridge no longer has this session (stopped, expired, or the
    // app-server restarted). Clients stop polling instead of spinning on [].
    ended: !bridge.hasRealtimeSession(sessionId),
    events,
    latestId: events.length ? events[events.length - 1].id : (Number.isFinite(afterId) ? afterId : 0),
  });
});

function buildRealtimeClientSecretBody(req: express.Request): any {
  const mode = String(req.body?.mode || req.body?.type || '').trim().toLowerCase();
  if (mode === 'transcription') {
    const language = sanitizeRealtimeLanguage(req.body?.language);
    const transcription: any = {
      model: sanitizeRealtimeTranscriptionModel(req.body?.transcriptionModel),
    };
    if (language) transcription.language = language;
    return {
      session: {
        type: 'transcription',
        audio: {
          input: {
            noise_reduction: { type: 'near_field' },
            transcription,
          },
        },
      },
    };
  }

  const model = sanitizeRealtimeModel(req.body?.model);
  const voice = sanitizeRealtimeVoice(req.body?.voice);
  const speed = sanitizeRealtimeSpeed(req.body?.speed);
  const instructions = sanitizeRealtimeInstructions(req.body?.instructions);
  const body: any = {
    session: {
      type: 'realtime',
      model,
      audio: {
        output: { voice, speed },
      },
    },
  };
  if (instructions) body.session.instructions = instructions;
  return body;
}

async function createRealtimeClientSecret(req: express.Request): Promise<{ value: string; auth: RealtimeAuthCandidate['auth']; data: any; sourceToken: string }> {
  const authCandidates = await getRealtimeAuthCandidates();
  if (!authCandidates.length) {
    throw Object.assign(new Error('OpenAI Realtime requires OPENAI_REALTIME_API_KEY, OPENAI_API_KEY, VOICE_TOOLS_OPENAI_KEY, or a connected OpenAI Codex OAuth account.'), { status: 400 });
  }

  const body = buildRealtimeClientSecretBody(req);
  let lastFailure: { status: number; data: any; auth: RealtimeAuthCandidate['auth'] } | null = null;
  for (const candidate of authCandidates) {
    const upstream = await fetch(REALTIME_CLIENT_SECRETS_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${candidate.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await upstream.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (upstream.ok) {
      const value = String(data?.client_secret?.value || data?.value || data?.client_secret || '').trim();
      if (!value) throw Object.assign(new Error('OpenAI Realtime client secret response did not include a token.'), { status: 502, details: data });
      return { value, auth: candidate.auth, data, sourceToken: candidate.token };
    }

    lastFailure = { status: upstream.status, data, auth: candidate.auth };
    const shouldTryNextAuth = upstream.status === 401 || upstream.status === 403;
    if (!shouldTryNextAuth) break;
  }

  const data = lastFailure?.data;
  throw Object.assign(new Error(data?.error?.message || data?.error || `OpenAI Realtime request failed (${lastFailure?.status || 502})`), {
    status: lastFailure?.status || 502,
    auth: lastFailure?.auth,
    details: data,
  });
}

router.post('/api/realtime/client-secret', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await createRealtimeClientSecret(req);
    const mode = String(req.body?.mode || req.body?.type || '').trim().toLowerCase();
    const resolvedModel = mode !== 'transcription' ? sanitizeRealtimeModel(req.body?.model) : '';
    res.json({ success: true, auth: result.auth, model: resolvedModel || undefined, ...result.data });
  } catch (err: any) {
    res.status(Number(err?.status || 502)).json({
      success: false,
      auth: err?.auth,
      error: err?.message || String(err),
      details: err?.details,
    });
  }
});

router.post('/api/realtime/call', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let sdp = String(req.body?.sdp || '');
  if (!sdp.endsWith('\r\n')) {
    sdp = `${sdp.replace(/\s+$/g, '')}\r\n`;
  }
  const sdpDiagnostics = {
    sdpLength: sdp.length,
    startsWithV: sdp.startsWith('v='),
    hasAudio: /\r?\nm=audio\s/i.test(sdp),
    firstLine: sdp.split(/\r?\n/, 1)[0] || '',
  };
  if (!sdpDiagnostics.startsWithV || !sdpDiagnostics.hasAudio) {
    res.status(400).json({
      success: false,
      error: `Valid Realtime SDP audio offer is required. Received ${sdp.length} bytes.`,
      ...sdpDiagnostics,
    });
    return;
  }
  try {
    const secret = await createRealtimeClientSecret(req);
    const callUrl = `https://api.openai.com/v1/realtime/calls?model=${encodeURIComponent(sanitizeRealtimeModel(req.body?.model))}`;
    const callRealtime = (token: string, auth?: RealtimeAuthCandidate['auth']) => fetch(callUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/sdp',
        ...(auth === 'openai_codex_oauth' ? buildCodexCloudflareHeaders(token) : {}),
      },
      body: sdp,
    });
    let upstream = await callRealtime(secret.value, secret.auth);
    const answer = await upstream.text();
    if (!upstream.ok) {
      // OpenAI occasionally returns a plain 500 when the SDP exchange uses the
      // minted client secret, especially with Codex OAuth-backed Realtime auth.
      // Retry with the source token on transient upstream failures.
      const shouldRetryWithSourceToken =
        secret.sourceToken
        && secret.sourceToken !== secret.value
        && (upstream.status === 500 || upstream.status === 502 || upstream.status === 503);
      if (shouldRetryWithSourceToken) {
        const retry = await callRealtime(secret.sourceToken, secret.auth);
        const retryAnswer = await retry.text();
        if (retry.ok) {
          console.warn('[Realtime] /api/realtime/call recovered via source auth token', {
            originalStatus: upstream.status,
            auth: secret.auth,
            ...sdpDiagnostics,
          });
          res.type('application/sdp').send(retryAnswer);
          return;
        }
        console.warn('[Realtime] /api/realtime/call source-token retry failed', {
          originalStatus: upstream.status,
          retryStatus: retry.status,
          auth: secret.auth,
          ...sdpDiagnostics,
          error: retryAnswer.slice(0, 500),
        });
      }
      console.warn('[Realtime] /api/realtime/call upstream failed', {
        status: upstream.status,
        auth: secret.auth,
        ...sdpDiagnostics,
        error: answer.slice(0, 500),
      });
      res.status(upstream.status).json({
        success: false,
        auth: secret.auth,
        error: answer || `Realtime call failed (${upstream.status})`,
        upstreamStatus: upstream.status,
        ...sdpDiagnostics,
      });
      return;
    }
    res.type('application/sdp').send(answer);
  } catch (err: any) {
    res.status(Number(err?.status || 502)).json({
      success: false,
      auth: err?.auth,
      error: err?.message || String(err),
      details: err?.details,
    });
  }
});
