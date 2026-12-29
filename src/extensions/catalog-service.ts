import { getConfig } from '../config/config.js';
import { isConnected as isAnthropicConnected } from '../auth/anthropic-oauth.js';
import { isConnected as isOpenAIConnected } from '../auth/openai-oauth.js';
import { getXApiOAuthStatus } from '../auth/x-api-oauth.js';
import {
  getVercelCredentials,
  loadSavedConnections,
  type SavedConnectionsMap,
  type VercelCredentials,
} from '../integrations/connection-state.js';
import { getConnectorStatuses } from '../integrations/connector-registry.js';
import { getMCPManager } from '../gateway/mcp-manager.js';
import { resolveAnthropicReadAccount } from '../gateway/provider-accounts.js';
import { loadObsidianBridgeState } from '../gateway/obsidian/bridge.js';
import { listExtensionDescriptors } from './registry.js';
import type {
  ExtensionDescriptor,
  ExtensionKind,
  LoadedExtensionDescriptor,
} from './types.js';
import { ensurePrometheusExtensionRuntimeLoaded } from './extension-bootstrap.js';
import { getExtensionRuntimeRegistry } from './runtime-registry.js';
import { ConnectionStore } from '../connections/connection-store.js';
import { overlayConnectionOnConnectorState, pickCatalogConnectionRecord } from './catalog-connector-state.js';
import { accountRuntimeTools } from '../connections/connection-ops-summary.js';

type CatalogState = Record<string, unknown>;

export type CatalogItem<TState extends CatalogState = CatalogState> = ExtensionDescriptor & {
  state: TState;
};

type ConnectorStatusMap = Record<
  string,
  {
    connected: boolean;
    hasCredentials: boolean;
    authType: string;
    account?: Record<string, unknown>;
    grantedScopes?: string[];
    expiresAt?: number;
    refreshAvailable?: boolean;
  }
>;

function buildConnectorState(
  descriptor: LoadedExtensionDescriptor,
  savedConnections: SavedConnectionsMap,
  statuses: ConnectorStatusMap,
  vercelCredentials: VercelCredentials | null,
) {
  const saved = savedConnections[descriptor.id] || {};
  const authType = descriptor.setup?.authType || 'none';

  if (descriptor.id === 'vercel') {
    return {
      connected: !!vercelCredentials?.apiKey,
      hasCredentials: !!vercelCredentials?.apiKey,
      available: true,
      authType,
      connectedAt:
        typeof saved.connectedAt === 'number'
          ? saved.connectedAt
          : vercelCredentials?.apiKey
            ? Date.now()
            : undefined,
    };
  }

  if (descriptor.id === 'obsidian') {
    const bridge = loadObsidianBridgeState();
    const connectedVaults = bridge.vaults.filter((vault) => vault.enabled !== false);
    return {
      connected: connectedVaults.length > 0,
      hasCredentials: connectedVaults.length > 0,
      available: true,
      authType,
      connectedAt: connectedVaults[0]?.connectedAt
        ? Date.parse(connectedVaults[0].connectedAt)
        : typeof saved.connectedAt === 'number'
          ? saved.connectedAt
          : undefined,
      vaultCount: bridge.vaults.length,
      enabledVaultCount: connectedVaults.length,
    };
  }

  if (descriptor.id === 'x') {
    const configManager = getConfig();
    const status = getXApiOAuthStatus(configManager.getConfigDir());
    return {
      connected: status.connected,
      hasCredentials: status.credentialsConfigured || status.connected,
      available: true,
      authType: 'oauth',
      tokenSource: status.tokenSource,
      username: status.username,
      user_id: status.user_id,
      refreshAvailable: status.refresh_available,
      redirectUri: status.redirect_uri,
      connectedAt:
        typeof (saved as { connectedAt?: number }).connectedAt === 'number'
          ? (saved as { connectedAt?: number }).connectedAt
          : status.connected
            ? Date.now()
            : undefined,
    };
  }

  const status = statuses[descriptor.id];
  const savedConnected = Boolean((saved as { connected?: boolean }).connected);
  const connected =
    authType === 'browser_session'
      ? savedConnected
      : Boolean(status?.connected);
  return {
    connected,
    hasCredentials:
      Boolean(status?.hasCredentials) ||
      (authType === 'browser_session'
        ? savedConnected
        : false),
    available: true,
    authType,
    account: status?.account,
    grantedScopes: status?.grantedScopes,
    expiresAt: status?.expiresAt,
    refreshAvailable: status?.refreshAvailable,
    redirectUri: (status as { redirectUri?: string } | undefined)?.redirectUri,
    connectedAt:
      typeof (saved as { connectedAt?: number }).connectedAt === 'number'
        ? (saved as { connectedAt?: number }).connectedAt
        : undefined,
  };
}

function buildProviderState(descriptor: LoadedExtensionDescriptor) {
  const configManager = getConfig();
  const raw = (configManager.getConfig() as any) || {};
  const llm = raw.llm || {};
  const providers = llm.providers || {};
  const providerConfig = providers[descriptor.id] || {};
  const active = String(llm.provider || 'ollama') === descriptor.id;
  const authType = descriptor.setup?.authType || 'none';
  const configDir = configManager.getConfigDir();

  let configured = false;
  let connected: boolean | undefined;

  switch (descriptor.id) {
    case 'openai_codex':
      connected = isOpenAIConnected(configDir);
      configured = connected;
      break;
    case 'anthropic':
      connected = isAnthropicConnected(configDir, resolveAnthropicReadAccount(providerConfig));
      configured =
        connected || !!String(providerConfig?.model || '').trim();
      break;
    default:
      if (authType === 'api_key') {
        configured = !!String(providerConfig?.api_key || '').trim();
        connected = configured;
      } else if (authType === 'none') {
        configured = true;
      } else {
        configured = true;
      }
      break;
  }

  return {
    configured,
    connected,
    active,
    available: true,
    authType,
  };
}

function buildMcpPresetState(descriptor: LoadedExtensionDescriptor) {
  const mcpManager = getMCPManager();
  const configs = mcpManager.getConfigs();
  const statuses = mcpManager.getStatus();
  const configuredInstanceIds = configs
    .filter((config) => config.id === descriptor.id)
    .map((config) => config.id);
  const connectedInstanceIds = statuses
    .filter((status) => status.id === descriptor.id && status.status === 'connected')
    .map((status) => status.id);

  return {
    available: true,
    configuredInstanceIds,
    connectedInstanceIds,
  };
}

function safeGetConnectorStatuses(): ConnectorStatusMap {
  try {
    return getConnectorStatuses();
  } catch {
    return {};
  }
}

function buildCatalogItems(kind: ExtensionKind): CatalogItem[] {
  const descriptors = listExtensionDescriptors(kind);
  const canonical = new ConnectionStore(getConfig().getConfigDir());

  if (kind === 'connector') {
    const savedConnections = loadSavedConnections();
    const statuses = safeGetConnectorStatuses();
    const vercelCredentials = getVercelCredentials();
    ensurePrometheusExtensionRuntimeLoaded();
    const registry = getExtensionRuntimeRegistry();
    const toolsByConnector = new Map<string, string[]>();
    for (const { name } of registry.listTools()) {
      const id = registry.getConnectorIdForTool(name);
      if (!id) continue;
      if (!toolsByConnector.has(id)) toolsByConnector.set(id, []);
      toolsByConnector.get(id)!.push(name);
    }
    return descriptors.map((descriptor) => {
      const latest = pickCatalogConnectionRecord(canonical.findByService(descriptor.id));
      const baseState = buildConnectorState(descriptor, savedConnections, statuses, vercelCredentials);
      const id = descriptor.id;
      const runtime = registry.getConnector(id);
      const registered = toolsByConnector.get(id) || [];
      // The OAuth registry does not cover key-backed runtimes such as Vercel.
      let live: { connected: boolean } | undefined = statuses[id];
      if (!live && runtime?.isConnected) {
        try { live = { connected: runtime.isConnected() === true }; } catch { /* unknown */ }
      }
      const state: CatalogState = latest
        ? overlayConnectionOnConnectorState(baseState, latest, live, registered)
        : { ...baseState, ...(live && { connected: live.connected }) };
      const failure = registry.lastConnectorAuthFailure(id);
      if (failure && state.connected && failure > (Date.parse(latest?.updatedAt || '') || 0)) {
        state.recentAuthFailure = true;
        state.verified = false;
        state.health = 'degraded';
      }
      // Keep the editable grant intact. The list the model can call may be smaller.
      state.runtimeTools = state.connected ? accountRuntimeTools(latest, registered, name => registry.isToolAvailable(name)) : [];
      return { ...stripSourcePath(descriptor), state };
    });
  }

  return descriptors.map((descriptor) => {
    let state: CatalogState;
    if (kind === 'provider') {
      state = buildProviderState(descriptor);
    } else {
      state = buildMcpPresetState(descriptor);
    }
    const latest = canonical.findByService(descriptor.id)[0];
    return { ...stripSourcePath(descriptor), state: latest ? {
      ...state,
      connectionId: latest.id,
      connected: latest.authenticated,
      configured: latest.configured,
      authenticated: latest.authenticated,
      registered: latest.registered,
      exposed: latest.exposed,
      verified: latest.verified,
      authState: latest.authState,
      health: latest.health,
      contractVersion: latest.contractVersion,
      migration: latest.migration,
      account: latest.account,
      resources: latest.resources,
      grantedCapabilities: latest.grantedCapabilities,
      grantedScopes: latest.grantedScopes,
      capabilityGrants: latest.capabilityGrants,
      registeredTools: latest.registeredTools,
      availableTools: latest.availableTools || latest.registeredTools,
      exposedTools: latest.exposedTools,
      tools: latest.tools,
      providerApp: latest.providerApp,
      verification: latest.verification,
      lastVerifiedAt: latest.lastVerifiedAt,
      lastHealthCheckAt: latest.lastHealthCheckAt,
      lastError: latest.lastError,
    } : state };
  });
}

function stripSourcePath(descriptor: LoadedExtensionDescriptor): ExtensionDescriptor {
  const { sourcePath: _sourcePath, ...rest } = descriptor;
  return rest;
}

export function buildExtensionsCatalog(kind?: ExtensionKind) {
  if (kind) {
    return buildCatalogItems(kind);
  }
  return {
    providers: buildCatalogItems('provider'),
    connectors: buildCatalogItems('connector'),
    mcpPresets: buildCatalogItems('mcp_preset'),
    integrations: buildCatalogItems('integration'),
  };
}
