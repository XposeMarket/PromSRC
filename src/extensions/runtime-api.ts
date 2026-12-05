import type { LoadedExtensionDescriptor } from './types.js';
import type { ConnectionAdapter } from '../connections/types.js';
import type { ConnectionToolClassifier } from '../connections/tool-classifier.js';
import type { ConnectionVerifier } from '../connections/verification-service.js';
import type { PromptSignalConfig } from '../runtime/prompt-signal-matcher.js';

export type PrometheusExtensionTrustLevel =
  | 'core'
  | 'bundled'
  | 'local'
  | 'third_party'
  | 'marketplace';

export type PrometheusExtensionCapability =
  | 'email'
  | 'calendar'
  | 'drive'
  | 'chat'
  | 'crm'
  | 'payments'
  | 'analytics'
  | 'social'
  | 'code-hosting'
  | 'memory-source'
  | 'mcp-server'
  | 'model-provider'
  | string;

export interface PrometheusExtensionActivation {
  onStartup?: boolean;
  whenToolsRequested?: string[];
  whenCapabilityRequested?: string[];
  whenConnected?: boolean;
  /** Optional aliases used by the natural-language activation planner. */
  aliases?: string[];
  /** Skill-style message signals: phrases, allOf, anyOf, and noneOf. */
  message?: PromptSignalConfig;
}

export interface PrometheusExtensionContracts {
  tools?: string[];
  capabilities?: PrometheusExtensionCapability[];
  connectors?: string[];
  providers?: string[];
  mcpPresets?: string[];
  memorySources?: string[];
  contextProviders?: string[];
}

export interface PrometheusToolExecutionResult {
  result: string;
  error: boolean;
  extra?: any;
  data?: any;
  artifacts?: any[];
}

export interface PrometheusToolContext {
  signal?: AbortSignal;
  extensionId: string;
  trustLevel: PrometheusExtensionTrustLevel;
  /**
   * Resolve a saved credential field for a connector from the secure vault.
   * User-built connectors call this instead of ever hardcoding secrets in their
   * index.js — the value is whatever the user entered in the Connections panel.
   * `connectorId` defaults to the calling extension's id.
   */
  getCredential: (fieldKey: string, connectorId?: string) => string | undefined;
}

export interface PrometheusExtensionTool {
  name: string;
  description: string;
  parameters: Record<string, any>;
  connectorId?: string;
  capability?: PrometheusExtensionCapability;
  optional?: boolean;
  /** Explicit side-effect declaration used by the approval policy. Omitted metadata fails closed. */
  sideEffects?: import('../gateway/tool-capabilities.js').ToolCapabilityMetadata;
  execute: (args: any, context: PrometheusToolContext) => Promise<PrometheusToolExecutionResult>;
}

export interface PrometheusConnectorRuntime {
  id: string;
  name: string;
  authType?: string;
  capabilities?: PrometheusExtensionCapability[];
  toolNames?: string[];
  isConnected?: () => boolean;
  hasCredentials?: () => boolean;
  describeStatus?: () => string | Record<string, any>;
}

export interface PrometheusProviderRuntime {
  id: string;
  name: string;
  capabilities?: PrometheusExtensionCapability[];
}

export interface PrometheusMcpPresetRuntime {
  id: string;
  name: string;
  config: Record<string, any>;
}

export interface PrometheusRouteRuntime {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  handler: (...args: any[]) => any;
}

export interface PrometheusHookRuntime {
  event: string;
  handler: (...args: any[]) => any;
}

export interface PrometheusMemorySourceRuntime {
  id: string;
  name: string;
  search?: (...args: any[]) => Promise<any>;
  read?: (...args: any[]) => Promise<any>;
}

export interface PrometheusContextProviderRuntime {
  id: string;
  name: string;
  buildContext: (...args: any[]) => Promise<string> | string;
}

export interface PrometheusExtensionRuntimeRecord {
  id: string;
  manifest?: LoadedExtensionDescriptor;
  trustLevel: PrometheusExtensionTrustLevel;
  activation?: PrometheusExtensionActivation;
  contracts?: PrometheusExtensionContracts;
}

export interface PrometheusExtensionApi {
  registerTool(tool: PrometheusExtensionTool): void;
  unregisterTool(name: string): void;
  registerConnector(connector: PrometheusConnectorRuntime): void;
  registerProvider(provider: PrometheusProviderRuntime): void;
  registerMcpPreset(preset: PrometheusMcpPresetRuntime): void;
  registerRoute(route: PrometheusRouteRuntime): void;
  registerHook(hook: PrometheusHookRuntime): void;
  registerMemorySource(source: PrometheusMemorySourceRuntime): void;
  registerContextProvider(provider: PrometheusContextProviderRuntime): void;
  registerConnectionAdapter(adapter: ConnectionAdapter): void;
  registerConnectionVerifier(verifier: ConnectionVerifier): void;
  registerToolClassifier(classifier: ConnectionToolClassifier): void;
}

export interface PrometheusExtensionDefinition {
  id: string;
  activation?: PrometheusExtensionActivation;
  contracts?: PrometheusExtensionContracts;
  trustLevel?: PrometheusExtensionTrustLevel;
  register(api: PrometheusExtensionApi): void;
  deactivate?(): void | Promise<void>;
}

export function definePrometheusExtension(
  definition: PrometheusExtensionDefinition,
): PrometheusExtensionDefinition {
  return definition;
}
