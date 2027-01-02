/**
 * src/config/config-schema.ts
 *
 * Zod schema for PrometheusConfig — typed validation replacing the legacy
 * manual type-checking and redactConfigForUI() gymnastics.
 *
 * Usage:
 *   import { PrometheusConfigSchema, parseConfig } from './config-schema';
 *   const result = PrometheusConfigSchema.safeParse(rawJson);
 *
 * Step 30.1 of Phase 6 refactor.
 */

import { z } from 'zod';

const PUBLIC_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;

function normalizeStoredReasoningEffort(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const effort = value.trim().toLowerCase();
  if (!effort) return undefined;
  // Older settings used these as disabled/minimal levels. Preserve those
  // settings without allowing either legacy spelling into the public schema.
  return effort === 'none' || effort === 'minimal' ? 'low' : effort;
}

const ReasoningEffortSchema = z.preprocess(
  normalizeStoredReasoningEffort,
  z.enum(PUBLIC_REASONING_EFFORTS).optional(),
);

const OptionalReasoningEffortSchema = ReasoningEffortSchema;

// ─── Primitives ──────────────────────────────────────────────────────────────

const ProviderIDSchema = z.string().min(1);

// ─── LLM Providers ──────────────────────────────────────────────────────────

const OllamaProviderSchema = z.object({
  endpoint: z.string().url().or(z.string().startsWith('http')),
  model: z.string(),
});

const LlamaCppProviderSchema = z.object({
  endpoint: z.string(),
  model: z.string(),
  api_key: z.string().optional(),
});

const LMStudioProviderSchema = z.object({
  endpoint: z.string(),
  model: z.string(),
  api_key: z.string().optional(),
});

// Accepted reasoning effort levels for providers that expose one.
// Anthropic additionally accepts "max"; providers that do not support it must
// clamp or reject it at their adapter/UI boundary.
const OpenAIProviderSchema = z.object({
  api_key: z.string(),   // may be "vault:<key>" or "env:VAR"
  model: z.string(),
  reasoning_effort: ReasoningEffortSchema,
  speed: z.enum(['standard', 'fast']).optional(),
  tool_choice: z.enum(['auto', 'required']).optional(),
});

const OpenAICodexProviderSchema = z.object({
  astra_low_verbosity: z.boolean().optional(),
  model: z.string(),
  reasoning_effort: ReasoningEffortSchema,
  speed: z.enum(['standard', 'fast']).optional(),
  tool_choice: z.enum(['auto', 'required']).optional(),
});

const AnthropicProviderSchema_LLM = z.object({
  model: z.string(),
  reasoning_effort: ReasoningEffortSchema,
  speed: z.enum(['standard', 'fast']).optional(),
  extended_thinking: z.boolean().optional(),
  // Anthropic cache controls: default volatile context after history; retain up to
  // eight static tool categories across turns. False restores per-turn expiry.
  volatile_context_in_system: z.boolean().optional(),
  sticky_tool_categories: z.boolean().optional(),
  thinking_budget: z.number().int().min(1024).optional(),
  // Claude Fast Mode — faster output on the same Opus model (no quality
  // downgrade). Supported on Opus 4.6/4.7/4.8 via the Messages API `speed` field.
  fast_mode: z.boolean().optional(),
});

const PerplexityProviderSchema = z.object({
  api_key: z.string(),
  model: z.string(),
  reasoning_effort: ReasoningEffortSchema,
});

const GeminiProviderSchema = z.object({
  api_key: z.string(),
  model: z.string(),
});

const ProviderConfigValueSchema = z.record(z.unknown());

const LLMConfigSchema = z.object({
  provider: ProviderIDSchema,
  accountId: z.string().optional(),
  providers: z.record(ProviderConfigValueSchema),
});

const ImageGenerationConfigSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  save_to_workspace: z.boolean().optional(),
  default_output_dir: z.string().optional(),
  providers: z.record(z.record(z.unknown())).optional(),
});

const VideoGenerationConfigSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  save_to_workspace: z.boolean().optional(),
  default_output_dir: z.string().optional(),
  duration: z.number().optional(),
  resolution: z.string().optional(),
  providers: z.record(z.record(z.unknown())).optional(),
});

// ─── Tool Permissions ────────────────────────────────────────────────────────

const ToolPermissionsSchema = z.object({
  shell: z.object({
    workspace_only: z.boolean(),
    confirm_destructive: z.boolean(),
    blocked_patterns: z.array(z.string()),
    allowed_commands: z.array(z.string()).optional(),
    allowed_windows_read_commands: z.array(z.string()).optional(),
    allowed_windows_system_commands: z.array(z.string()).optional(),
    allowed_custom_commands: z.array(z.string()).optional(),
    approval_mode: z.enum(['default', 'lite']).optional(),
  }),
  files: z.object({
    allowed_paths: z.array(z.string()),
    blocked_paths: z.array(z.string()),
  }),
  browser: z.object({
    profile: z.string(),
    headless: z.boolean(),
  }),
});

// ─── Agent Definition ────────────────────────────────────────────────────────

const AgentToolPolicySchema = z.object({
  allow:   z.array(z.string()).optional(),
  deny:    z.array(z.string()).optional(),
  profile: z.enum(['minimal', 'coding', 'web', 'full']).optional(),
});

const AgentPersonalitySchema = z.object({
  archetype: z.string().min(1),
  tone: z.string().min(1),
  humor: z.enum(['none', 'dry', 'light', 'playful', 'sharp']),
  seriousness: z.enum(['low', 'balanced', 'high']),
  warmth: z.enum(['reserved', 'steady', 'warm']),
  directness: z.enum(['gentle', 'balanced', 'blunt']),
  quirks: z.array(z.string()).optional(),
  avoid: z.array(z.string()).optional(),
});

const AgentIdentitySchema = z.object({
  displayName: z.string().min(1),
  shortName: z.string().optional(),
  namingRationale: z.string().optional(),
  personality: AgentPersonalitySchema.optional(),
  voiceGuidelines: z.string().optional(),
}).passthrough();

const AgentDefinitionSchema = z.object({
  id:          z.string().min(1),
  name:        z.string().min(1),
  description: z.string().optional(),
  emoji:       z.string().optional(),
  pet:         z.string().optional(),
  identity:    AgentIdentitySchema.optional(),
  roleType:    z.string().optional(),
  teamRole:    z.string().optional(),
  teamAssignment: z.string().optional(),
  teamId: z.string().optional(),
  workspace:   z.string().optional(),
  executionWorkspace: z.string().optional(),
  allowedWorkPaths: z.array(z.string()).optional(),
  marketplaceProfile: z.record(z.unknown()).optional(),
  skillIds:    z.array(z.string()).optional(),
  model:       z.string().optional(),
  reasoning_effort: ReasoningEffortSchema,
  tools:       AgentToolPolicySchema.optional(),
  default:     z.boolean().optional(),
  isTeamManager: z.boolean().optional(),
  bindings: z.array(z.object({
    channel:   z.enum(['telegram', 'discord', 'whatsapp']),
    accountId: z.string().optional(),
    peerId:    z.string().optional(),
  })).optional(),
  cronSchedule: z.string().optional(),
  maxSteps:    z.number().int().positive().optional(),
});

// ─── Channel Configs ─────────────────────────────────────────────────────────

const TelegramPersonaConfigSchema = z.object({
  enabled: z.boolean().optional(),
  agentId: z.string(),
  botToken: z.string().optional(),
  managedBotUserId: z.number().optional(),
  botUsername: z.string().optional(),
  allowedUserIds: z.array(z.number()).optional(),
  groupChatIds: z.array(z.number()).optional(),
  requireMentionInGroups: z.boolean().optional(),
  streamMode: z.enum(['full', 'partial']).optional(),
});

const TelegramTeamRoomConfigSchema = z.object({
  enabled: z.boolean().optional(),
  teamId: z.string(),
  chatId: z.number(),
  topicId: z.number().optional(),
  title: z.string().optional(),
  usePersonaIdentities: z.boolean().optional(),
});

const CompletionNotificationsConfigSchema = z.object({
  enabled: z.boolean().optional(),
  desktop: z.boolean().optional(),
  mobile: z.boolean().optional(),
  includeSummary: z.boolean().optional(),
  includeLink: z.boolean().optional(),
  summaryMaxChars: z.number().int().min(80).max(1200).optional(),
}).optional();

const TelegramConfigSchema = z.object({
  enabled:        z.boolean(),
  botToken:       z.string(),
  allowedUserIds: z.array(z.number()),
  streamMode:     z.enum(['full', 'partial']),
  personas:       z.record(TelegramPersonaConfigSchema).optional(),
  teamRooms:      z.record(TelegramTeamRoomConfigSchema).optional(),
  completionNotifications: CompletionNotificationsConfigSchema,
});

const DiscordConfigSchema = z.object({
  enabled:       z.boolean(),
  botToken:      z.string(),
  applicationId: z.string().optional(),
  guildId:       z.string().optional(),
  channelId:     z.string().optional(),
  webhookUrl:    z.string().optional(),
  completionNotifications: CompletionNotificationsConfigSchema,
});

const WhatsappConfigSchema = z.object({
  enabled:           z.boolean(),
  accessToken:       z.string(),
  phoneNumberId:     z.string(),
  businessAccountId: z.string().optional(),
  verifyToken:       z.string().optional(),
  webhookSecret:     z.string().optional(),
  testRecipient:     z.string().optional(),
  completionNotifications: CompletionNotificationsConfigSchema,
});

// ─── Top-Level Config Schema ─────────────────────────────────────────────────

export const PrometheusConfigSchema = z.object({
  managedChromeCacheMiB: z.number().int().nonnegative().optional(),
  version: z.string(),

  gateway: z.object({
    port: z.number().int().min(1).max(65535),
    host: z.string(),
    https: z.object({
      enabled: z.boolean(),
      port: z.number().int().min(1).max(65535),
      pfxPath: z.string().optional(),
      passphrase: z.string().optional(),
      keyPath: z.string().optional(),
      certPath: z.string().optional(),
    }).optional(),
    auth: z.object({
      enabled: z.boolean(),
      token:   z.string().optional(),
    }),
    remoteAccess: z.object({
      enabled:   z.boolean(),
      mode:      z.enum(['tailscale-funnel', 'custom']),
      publicUrl: z.string(),
    }).optional(),
  }),

  ollama: z.object({
    endpoint:    z.string(),
    timeout:     z.number().int().positive(),
    concurrency: z.object({
      llm_workers:  z.number().int().min(1),
      tool_workers: z.number().int().min(1),
    }),
  }),

  models: z.object({
    primary: z.string(),
    roles: z.object({
      manager:  z.string(),
      executor: z.string(),
      verifier: z.string(),
    }),
  }),

  // Per-agent-type model defaults. Consulted at spawn time when an agent
  // has no explicit model override. Falls back to models.primary if unset.
  agent_model_defaults: z.object({
    main_chat:                     z.string().optional(),
    proposal_executor_high_risk:   z.string().optional(),
    proposal_executor_low_risk:    z.string().optional(),
    manager:                       z.string().optional(),
    team_manager:                  z.string().optional(),
    subagent:                      z.string().optional(),
    team_subagent:                 z.string().optional(),
    background_spawn:              z.string().optional(),
    // Per-role-type subagent defaults (checked before generic 'subagent' fallback)
    subagent_planner:              z.string().optional(),
    subagent_orchestrator:         z.string().optional(),
    subagent_researcher:           z.string().optional(),
    subagent_analyst:              z.string().optional(),
    subagent_builder:              z.string().optional(),
    subagent_operator:             z.string().optional(),
    subagent_verifier:             z.string().optional(),
    // Switch model tiers — resolved by switch_model tool at runtime
    switch_model_low:              z.string().optional(), // speed tier (e.g. "anthropic/claude-haiku-4-5-20251001")
    switch_model_medium:           z.string().optional(), // careful tier (e.g. "openai_codex/gpt-5.1-codex-mini")
    // Meta-coordinator model for ask_team_coordinator sessions
    coordinator:                   z.string().optional(),
  }).optional(),

  agent_model_default_reasoning: z.record(ReasoningEffortSchema).optional(),
  agent_model_default_speed: z.record(z.enum(['standard', 'fast'])).optional(),
  agent_model_default_accounts: z.record(z.string()).optional(),

  agent_model_default_templates: z.array(z.object({
    id: z.string(),
    name: z.string(),
    defaults: z.object({
      main_chat:                     z.string().optional(),
      proposal_executor_high_risk:   z.string().optional(),
      proposal_executor_low_risk:    z.string().optional(),
      manager:                       z.string().optional(),
      team_manager:                  z.string().optional(),
      subagent:                      z.string().optional(),
      team_subagent:                 z.string().optional(),
      background_spawn:              z.string().optional(),
      subagent_planner:              z.string().optional(),
      subagent_orchestrator:         z.string().optional(),
      subagent_researcher:           z.string().optional(),
      subagent_analyst:              z.string().optional(),
      subagent_builder:              z.string().optional(),
      subagent_operator:             z.string().optional(),
      subagent_verifier:             z.string().optional(),
      switch_model_low:              z.string().optional(),
      switch_model_medium:           z.string().optional(),
      coordinator:                   z.string().optional(),
    }).optional().default({}),
    reasoning: z.record(ReasoningEffortSchema).optional().default({}),
    speed: z.record(z.enum(['standard', 'fast'])).optional().default({}),
    accounts: z.record(z.string()).optional().default({}),
    created_at: z.string().optional(),
    updated_at: z.string().optional(),
  })).optional(),
  active_agent_model_default_template: z.string().optional(),
  default_agent_model_template: z.string().optional(),

  tools: z.object({
    enabled:     z.array(z.string()),
    workspace_mode: z.enum(['prometheus', 'terminal-first']).optional(),
    permissions: ToolPermissionsSchema,
  }),

  skills: z.object({
    directory:    z.string(),
    registries:   z.array(z.string()),
    auto_update:  z.boolean(),
  }),

  memory: z.object({
    provider:        z.string(),
    path:            z.string(),
    embedding_model: z.string(),
    embeddings: z.object({
      provider: z.string().optional(),
      allow_cloud: z.boolean().optional(),
      auto_backfill: z.boolean().optional(),
      auto_backfill_limit: z.number().int().min(0).max(2000).optional(),
      providers: z.record(z.record(z.unknown())).optional(),
    }).optional(),
  }),

  memory_options: z.object({
    auto_confirm:     z.boolean().optional(),
    audit:            z.boolean().optional(),
    truncate_length:  z.number().int().optional(),
  }).optional(),

  heartbeat: z.object({
    enabled:           z.boolean(),
    interval_minutes:  z.number().int().positive(),
    workspace_file:    z.string(),
  }),

  workspace: z.object({
    path: z.string(),
  }),

  agents: z.array(AgentDefinitionSchema).optional(),

  session: z.object({
    maxMessages:            z.number().int().optional(),
    contextSelections: z.record(z.object({ mode: z.enum(['standard', 'maximum', 'custom']), tokens: z.number().int().min(1024).optional(), extendedAcknowledged: z.boolean().optional() })).optional(),
    backgroundCompaction: z.boolean().optional(),
    backgroundCompactionRatio: z.number().min(0.5).max(0.95).optional(),
    compactionThresholdMode: z.enum(['auto', 'manual']).optional(),
    compactionThreshold:    z.union([z.literal('auto'), z.number().min(0.4).max(0.95)]).optional(),
    memoryFlushThreshold:   z.number().min(0).max(1).optional(),
    compactionMinMessages:  z.number().int().min(2).max(120).optional(),
    rollingCompactionEnabled: z.boolean().optional(),
    rollingCompactionMessageCount: z.number().int().min(10).max(120).optional(),
    rollingCompactionToolTurns: z.number().int().min(1).max(12).optional(),
    busyComposerMode: z.enum(['queue', 'steer']).optional(),
    rollingCompactionSummaryMaxWords: z.number().int().min(80).max(1500).optional(),
    rollingCompactionModel: z.string().optional(),
    autoSettleAfterDays: z.number().int().min(0).max(3650).optional(),
    autoSettleAfterMs: z.number().int().min(0).max(3650 * 24 * 60 * 60 * 1000).optional(),
    autoSettleCustomDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    autoSettleCustomCutoffAt: z.number().int().positive().optional(),
    autoSettleActivationAt: z.number().int().positive().optional(),
    mainChatGoals: z.object({
      enabled: z.boolean().optional(),
      autoResumeOnRestart: z.boolean().optional(),
      summaryEveryTurns: z.number().int().min(1).max(50).optional(),
      summaryMaxWords: z.number().int().min(120).max(1200).optional(),
      compactionModel: z.string().optional(),
      compactionReasoning: OptionalReasoningEffortSchema,
      completionVerificationEnabled: z.boolean().optional(),
      verifierModel: z.string().optional(),
      verifierReasoning: OptionalReasoningEffortSchema,
      maxConsecutiveRuntimeFailures: z.number().int().min(1).max(20).optional(),
      maxIterations: z.number().int().min(1).max(500).optional(),
      maxNoProgressTurns: z.number().int().min(1).max(50).optional(),
      permissions: z.object({
        approvalMode: z.enum(['normal', 'never']).optional(),
        hardDenyEnabled: z.boolean().optional(),
        recordDeniedActions: z.boolean().optional(),
        denyDestructiveGit: z.boolean().optional(),
        denyRemoteScriptExecution: z.boolean().optional(),
        denyDesktopCredentialEntry: z.boolean().optional(),
      }).optional(),
    }).optional(),
  }).optional(),

  // Legacy top-level telegram (kept for backward compat)
  telegram: TelegramConfigSchema.optional(),

  channels: z.object({
    telegram:  TelegramConfigSchema.optional(),
    discord:   DiscordConfigSchema.optional(),
    whatsapp:  WhatsappConfigSchema.optional(),
  }).optional(),

  search: z.object({
    preferred_provider: z.string().optional(),
    tinyfish_api_key:   z.string().optional(),
    tavily_api_key:     z.string().optional(),
    google_api_key:     z.string().optional(),
    google_cx:          z.string().optional(),
    brave_api_key:      z.string().optional(),
    search_rigor:       z.string().optional(),
    exa_api_key:        z.string().optional(),
    serper_api_key:     z.string().optional(),
    firecrawl_api_key:  z.string().optional(),
    jina_api_key:       z.string().optional(),
    linkup_api_key:     z.string().optional(),
    serpapi_api_key:    z.string().optional(),
    perplexity_api_key: z.string().optional(),
    searxng_url:        z.string().optional(),
  }).passthrough().optional(),

  llm: LLMConfigSchema.optional(),
  brain: z.object({
    enabled: z.boolean().optional(),
    skillLearning: z.object({
      autoReview: z.boolean().optional(),
    }).optional(),
  }).passthrough().optional(),
  /** Lets other computers the owner joins run jobs the owner approves. Off by default. */
  computers: z.object({
    icons: z.record(z.string(), z.enum(['computer', 'laptop', 'tower', 'server', 'gamepad', 'house'])).optional(),
    enabled: z.boolean().optional(),
    /** HTTPS address other computers use to reach this one. Defaults to the remote access address. */
    endpoint: z.string().max(300).optional(),
  }).optional(),
  problem_reports: z.object({
    mode: z.enum(['off', 'on_request', 'auto']).optional(),
  }).optional(),

  voice: z.object({
    spokenWork: z.object({
      revision: z.string().uuid(),
      route: z.object({
        providerId: z.string().min(1).max(80), model: z.string().min(1).max(160),
        reasoningEffort: z.string().max(32).nullish(), speed: z.enum(['standard', 'fast']),
        accountId: z.string().max(160).nullish(),
      }).nullable(),
    }).nullable().optional(),
    transcriptionChoice: z.object({ version:z.literal(1), mode:z.enum(['openai','xai','auto']), revision:z.string().min(1).max(80) }).nullable().optional().catch(undefined),
    // Legacy agent settings remain readable while voice.defaults is rolled out.
    agent: z.object({
      provider: z.enum(['openai_codex', 'openai_realtime', 'xai']).optional(),
      voice: z.string().max(80).optional(),
    }).optional(),
    defaults: z.object({
      provider: z.string().max(80).optional(),
      // Transitional alias accepted for configurations written by prerelease clients.
      providerId: z.string().max(80).optional(),
      model: z.string().max(160).optional(),
      voice: z.string().max(80).optional(),
      listenMode: z.enum(['push_to_talk', 'always_listening']).optional(),
    }).optional(),
    providers: z.record(z.object({
      kind: z.literal('openai_realtime_compatible').optional(),
      label: z.string().max(120).optional(),
      baseUrl: z.string().max(2048),
      model: z.string().max(160).optional(),
      voices: z.array(z.string().max(80)).max(40).optional(),
      apiKeyRef: z.string().max(160).optional(),
      enabled: z.boolean().optional(),
    })).optional(),
  }).optional(),
  image_generation: ImageGenerationConfigSchema.optional(),
  video_generation: VideoGenerationConfigSchema.optional(),

  hooks: z.object({
    enabled: z.boolean(),
    token:   z.string(),
    path:    z.string(),
    providers: z.record(z.object({
      enabled: z.boolean().optional(),
      secret: z.string().optional(),
      events: z.record(z.enum(['audit', 'wake', 'agent', 'ignore'])).optional(),
      deliver: z.boolean().optional(),
    })).optional(),
  }).optional(),

  agent_policy: z.object({
    retrieval_mode: z.string().optional(),
  }).optional(),

  agent_builder: z.object({
    enabled: z.boolean(),
    url:     z.string().optional(),
  }).optional(),

  creative_editor: z.object({
    enabled: z.boolean().optional(),
  }).optional(),
});

// ─── Inferred Type ───────────────────────────────────────────────────────────
// Use this instead of importing PrometheusConfig from types.ts when you want
// the schema-derived version (guaranteed to match validation).
export type ValidatedConfig = z.infer<typeof PrometheusConfigSchema>;

// ─── Parse helpers ───────────────────────────────────────────────────────────

/**
 * Validate a raw JSON object against the config schema.
 * Returns { success: true, data } or { success: false, error }.
 * Safe to call at startup — never throws.
 */
export function parseConfig(raw: unknown): z.SafeParseReturnType<typeof PrometheusConfigSchema._type, ValidatedConfig> {
  return PrometheusConfigSchema.safeParse(raw);
}

/**
 * Validate and throw on failure — useful for startup assertions.
 */
export function assertConfig(raw: unknown): ValidatedConfig {
  return PrometheusConfigSchema.parse(raw);
}

/**
 * Return a list of validation issues for display in the settings UI.
 * Returns an empty array if config is valid.
 */
export function getConfigErrors(raw: unknown): string[] {
  const result = PrometheusConfigSchema.safeParse(raw);
  if (result.success) return [];
  return result.error.issues.map(
    (issue) => `${issue.path.join('.')}: ${issue.message}`
  );
}
