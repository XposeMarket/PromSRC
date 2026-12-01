import { z } from 'zod';
import { PluginPermissionsSchema } from './permission-manifest.js';
import { ApiPluginSpecSchema, apiPluginDescriptorIssues } from './api-plugin/api-spec.js';
import type { ExtensionDescriptor } from './types.js';

const ExtensionKindSchema = z.enum(['provider', 'connector', 'mcp_preset', 'integration']);
const ExtensionTrustLevelSchema = z.enum(['core', 'bundled', 'local', 'third_party', 'marketplace']);
const ExtensionSetupFieldInputSchema = z.enum([
  'text',
  'password',
  'select',
  'textarea',
  'checkbox',
]);
const ExtensionSetupAuthTypeSchema = z.enum([
  'oauth',
  'api_key',
  'oauth_setup_token',
  'browser_session',
  'none',
]);

const ExtensionSetupFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  input: ExtensionSetupFieldInputSchema,
  required: z.boolean().optional(),
  placeholder: z.string().optional(),
  help: z.string().optional(),
  secret: z.boolean().optional(),
  options: z.array(z.string()).optional(),
});

const ExtensionPermissionSchema = z.object({
  icon: z.string().min(1),
  label: z.string().min(1),
});

const ExtensionRuntimeOptionsSchema = z.object({
  endpoint: z.string().optional(),
  chatCompletionsPath: z.string().optional(),
  modelsPath: z.string().optional(),
  messagesPath: z.string().optional(),
  staticModels: z.array(z.string()).optional(),
  defaultHeaders: z.record(z.string()).optional(),
  authHeader: z.enum(['bearer', 'x-api-key']).optional(),
  supportsLiveModelDiscovery: z.boolean().optional(),
  supportsReasoningEffort: z.boolean().optional(),
});

export const ExtensionDescriptorSchema = z.object({
  id: z.string().min(1),
  kind: ExtensionKindSchema,
  name: z.string().min(1),
  description: z.string().min(1),
  trustLevel: ExtensionTrustLevelSchema.optional(),
  category: z.string().optional(),
  enabledByDefault: z.boolean().optional(),
  docsUrl: z.string().optional(),
  tags: z.array(z.string()).optional(),
  activation: z
    .object({
      onStartup: z.boolean().optional(),
      whenToolsRequested: z.array(z.string()).optional(),
      whenCapabilityRequested: z.array(z.string()).optional(),
      whenConnected: z.boolean().optional(),
      aliases: z.array(z.string()).optional(),
      message: z
        .object({
          phrases: z.array(z.string()).optional(),
          allOf: z.array(z.array(z.string())).optional(),
          anyOf: z.array(z.string()).optional(),
          noneOf: z.array(z.string()).optional(),
          minScore: z.number().optional(),
        })
        .optional(),
    })
    .optional(),
  contracts: z
    .object({
      tools: z.array(z.string()).optional(),
      capabilities: z.array(z.string()).optional(),
      connectors: z.array(z.string()).optional(),
      providers: z.array(z.string()).optional(),
      mcpPresets: z.array(z.string()).optional(),
      memorySources: z.array(z.string()).optional(),
      contextProviders: z.array(z.string()).optional(),
    })
    .optional(),
  runtime: z.object({
    binding: z.string().min(1),
    entrypoint: z.string().min(1).optional(),
    setupEntrypoint: z.string().min(1).optional(),
    options: ExtensionRuntimeOptionsSchema.optional(),
  }),
  ui: z
    .object({
      color: z.string().optional(),
      permissions: z.array(ExtensionPermissionSchema).optional(),
    })
    .optional(),
  ownership: z
    .object({
      providerIds: z.array(z.string()).optional(),
      modelPrefixes: z.array(z.string()).optional(),
      toolNamespaces: z.array(z.string()).optional(),
      capabilities: z.array(z.string()).optional(),
      tools: z.array(z.string()).optional(),
    })
    .optional(),
  setup: z
    .object({
      authType: ExtensionSetupAuthTypeSchema.optional(),
      fields: z.array(ExtensionSetupFieldSchema).optional(),
      envVars: z.array(z.string()).optional(),
      scopes: z.array(z.string()).optional(),
      callback: z
        .object({
          port: z.number().int().positive().optional(),
          path: z.string().optional(),
        })
        .optional(),
      browserLogin: z
        .object({
          url: z.string().min(1),
          checkUrl: z.string().min(1),
        })
        .optional(),
      docsUrl: z.string().optional(),
      docsHint: z.string().optional(),
      statusMode: z.enum(['generic', 'oauth_connector', 'codex_oauth', 'anthropic_setup_token']).optional(),
    })
    .optional(),
  config: z
    .object({
      schema: z.record(z.unknown()).optional(),
      uiHints: z.record(z.object({ label: z.string().optional(), help: z.string().optional() })).optional(),
      defaults: z.record(z.unknown()).optional(),
    })
    .optional(),
  mcpPreset: z
    .object({
      transport: z.enum(['stdio', 'sse', 'http']).optional(),
      command: z.string().optional(),
      args: z.array(z.string()).optional(),
      envTemplate: z.record(z.string()).optional(),
      urlTemplate: z.string().optional(),
      headersTemplate: z.record(z.string()).optional(),
    })
    .optional(),
  compatibility: z.object({ pluginApi: z.string().optional(), prometheus: z.string().optional() }).optional(),
  permissions: z.union([PluginPermissionsSchema, z.object({
    network: z.array(z.string()).optional(), filesystem: z.array(z.string()).optional(),
    process: z.boolean().optional(), credentials: z.array(z.string()).optional(),
  }).strict().transform((p) => PluginPermissionsSchema.parse({
    network: p.network ? { hosts: p.network } : undefined,
    filesystem: p.filesystem ? { read: p.filesystem, write: p.filesystem } : undefined,
    secrets: p.credentials,
  }))]).optional(),
  api: ApiPluginSpecSchema.optional(),
  connection: z.object({
    schemaVersion: z.literal(1),
    aliases: z.array(z.string().min(1)).optional(),
    domains: z.array(z.string().min(1)).optional(),
    providerApp: z.object({
      provider: z.string().min(1).optional(),
      appType: z.enum(['oauth-app', 'github-app', 'public-client', 'confidential-client', 'unknown']).optional(),
      clientIdEnv: z.string().min(1).optional(),
      clientSecretEnv: z.string().min(1).optional(),
      externalSetupRequired: z.boolean().optional(),
    }).optional(),
    strategies: z.array(z.object({
      id: z.string().min(1), adapter: z.string().min(1), priority: z.number().optional(),
      capabilities: z.array(z.string()).optional(), readOnlyDefault: z.boolean().optional(),
      authentication: z.object({
        type: z.string().min(1), scopes: z.array(z.string()).optional(),
        capabilityScopes: z.record(z.array(z.string().min(1))).optional(), audience: z.string().optional(),
        authorizationUrl: z.string().url().optional(), tokenUrl: z.string().url().optional(), revokeUrl: z.string().url().optional(),
        pkceRequired: z.boolean().optional(), nonceRequired: z.boolean().optional(),
        callback: z.object({ host: z.string().optional(), port: z.number().int().positive().optional(), path: z.string().optional() }).optional(),
        clientIdEnv: z.string().min(1).optional(), clientSecretEnv: z.string().min(1).optional(),
      }).optional(),
      verification: z.array(z.string()).optional(), config: z.record(z.unknown()).optional(),
    })).min(1),
    requestedCapabilities: z.array(z.object({
      id: z.string().min(1), label: z.string().optional(), description: z.string().optional(),
      risk: z.enum(['read', 'write', 'high_impact']).optional(),
    })).optional(),
    verification: z.array(z.string()).optional(),
    toolPolicy: z.object({
      defaultExposure: z.enum(['all', 'read-only', 'none']).optional(),
      unknownTools: z.enum(['allow', 'review', 'blocked']).optional(),
    }).optional(),
  }).optional(),
});

export function parseExtensionDescriptor(raw: unknown, sourcePath: string): ExtensionDescriptor {
  const result = ExtensionDescriptorSchema.safeParse(raw);
  if (!result.success) {
    const message = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid extension descriptor at ${sourcePath}: ${message}`);
  }
  const apiIssues = apiPluginDescriptorIssues(result.data);
  if (apiIssues.length) throw new Error(`Invalid extension descriptor at ${sourcePath}: ${apiIssues.join('; ')}`);
  return result.data as ExtensionDescriptor;
}
