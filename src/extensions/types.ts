import type { PluginPermissions } from './permission-manifest.js';
import type { PromptSignalConfig } from '../runtime/prompt-signal-matcher.js';
import type { ApiPluginSpec } from './api-plugin/api-spec.js';

export type ExtensionKind = 'provider' | 'connector' | 'mcp_preset' | 'integration';
export type ExtensionTrustLevel = 'core' | 'bundled' | 'local' | 'third_party' | 'marketplace';

export type ExtensionSetupFieldInput =
  | 'text'
  | 'password'
  | 'select'
  | 'textarea'
  | 'checkbox';

export type ExtensionSetupAuthType =
  | 'oauth'
  | 'api_key'
  | 'oauth_setup_token'
  | 'browser_session'
  | 'none';

export type ExtensionConnectionAdapter =
  | 'oauth-pkce' | 'connector-oauth' | 'oauth-device-code' | 'oauth-manual-callback'
  | 'api-key' | 'setup-token' | 'browser-session' | 'cli-login'
  | 'mcp-oauth' | 'mcp-stdio' | 'mcp-http' | 'local-resource'
  | 'custom-http' | 'openai-compatible-model' | 'external-admin-approval' | 'composite';

export type ExtensionConnectionStrategy = {
  id: string;
  adapter: ExtensionConnectionAdapter | string;
  priority?: number;
  capabilities?: string[];
  readOnlyDefault?: boolean;
  authentication?: {
    type: string;
    scopes?: string[];
    /** Extra provider scopes added only when the matching capability is
     * explicitly requested on a non-read-only connection plan. */
    capabilityScopes?: Record<string, string[]>;
    audience?: string;
    authorizationUrl?: string;
    tokenUrl?: string;
    revokeUrl?: string;
    pkceRequired?: boolean;
    nonceRequired?: boolean;
    callback?: { host?: string; port?: number; path?: string };
    clientIdEnv?: string;
    clientSecretEnv?: string;
  };
  verification?: string[];
  config?: Record<string, unknown>;
};

export type ExtensionSetupField = {
  key: string;
  label: string;
  input: ExtensionSetupFieldInput;
  required?: boolean;
  placeholder?: string;
  help?: string;
  secret?: boolean;
  options?: string[];
};

export type ExtensionPermission = {
  icon: string;
  label: string;
};

export type ExtensionRuntimeOptions = {
  endpoint?: string;
  chatCompletionsPath?: string;
  modelsPath?: string;
  messagesPath?: string;
  staticModels?: string[];
  defaultHeaders?: Record<string, string>;
  authHeader?: 'bearer' | 'x-api-key';
  supportsLiveModelDiscovery?: boolean;
  supportsReasoningEffort?: boolean;
};

export type ExtensionDescriptor = {
  id: string;
  kind: ExtensionKind;
  name: string;
  description: string;
  trustLevel?: ExtensionTrustLevel;
  category?: string;
  enabledByDefault?: boolean;
  docsUrl?: string;
  tags?: string[];
  activation?: {
    onStartup?: boolean;
    whenToolsRequested?: string[];
    whenCapabilityRequested?: string[];
    whenConnected?: boolean;
    aliases?: string[];
    message?: PromptSignalConfig;
  };
  contracts?: {
    tools?: string[];
    capabilities?: string[];
    connectors?: string[];
    providers?: string[];
    mcpPresets?: string[];
    memorySources?: string[];
    contextProviders?: string[];
  };
  runtime: {
    binding: string;
    entrypoint?: string;
    setupEntrypoint?: string;
    options?: ExtensionRuntimeOptions;
  };
  ui?: {
    color?: string;
    permissions?: ExtensionPermission[];
  };
  ownership?: {
    providerIds?: string[];
    modelPrefixes?: string[];
    toolNamespaces?: string[];
    capabilities?: string[];
    tools?: string[];
  };
  setup?: {
    authType?: ExtensionSetupAuthType;
    fields?: ExtensionSetupField[];
    envVars?: string[];
    scopes?: string[];
    callback?: {
      port?: number;
      path?: string;
    };
    browserLogin?: {
      url: string;
      checkUrl: string;
    };
    docsUrl?: string;
    docsHint?: string;
    statusMode?: 'generic' | 'oauth_connector' | 'codex_oauth' | 'anthropic_setup_token';
  };
  config?: {
    schema?: Record<string, unknown>;
    uiHints?: Record<string, { label?: string; help?: string }>;
    defaults?: Record<string, unknown>;
  };
  mcpPreset?: {
    transport?: 'stdio' | 'sse' | 'http';
    command?: string;
    args?: string[];
    envTemplate?: Record<string, string>;
    urlTemplate?: string;
    headersTemplate?: Record<string, string>;
  };
  compatibility?: { pluginApi?: string; prometheus?: string };
  permissions?: PluginPermissions;
  /** Manifest-only REST API: one `connector_<id>_api_request` tool, no index.js (see api-plugin/api-spec.ts). */
  api?: ApiPluginSpec;
  connection?: {
    schemaVersion: 1;
    /** Natural-language/provider identities accepted by universal connection discovery. */
    aliases?: string[];
    /** Official provider hosts used as high-confidence discovery identities. */
    domains?: string[];
    providerApp?: {
      provider?: string;
      appType?: 'oauth-app' | 'github-app' | 'public-client' | 'confidential-client' | 'unknown';
      clientIdEnv?: string;
      clientSecretEnv?: string;
      externalSetupRequired?: boolean;
    };
    strategies: ExtensionConnectionStrategy[];
    requestedCapabilities?: Array<{ id: string; label?: string; description?: string; risk?: 'read' | 'write' | 'high_impact' }>;
    verification?: string[];
    toolPolicy?: { defaultExposure?: 'all' | 'read-only' | 'none'; unknownTools?: 'allow' | 'review' | 'blocked' };
  };
};

export type LoadedExtensionDescriptor = ExtensionDescriptor & {
  sourcePath: string;
};

export type ExtensionRegistry = {
  descriptors: LoadedExtensionDescriptor[];
  byId: Map<string, LoadedExtensionDescriptor>;
  byKind: Record<ExtensionKind, LoadedExtensionDescriptor[]>;
};
