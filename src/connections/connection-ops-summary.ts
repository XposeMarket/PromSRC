export function isLegacyCompatibilityConnection(record: any): boolean {
  return record?.adapterId === 'legacy'
    || record?.contractVersion === 1
    || record?.strategyId === 'legacy-compatibility';
}

export interface ConnectionOpsMcpStatus {
  status?: string;
  error?: string;
}

export interface ConnectionOpsLiveOverlay {
  connected: boolean;
  toolCount?: number;
  recentAuthFailure?: boolean;
  keyBacked?: boolean;
}

export interface ConnectionOpsSummary {
  id: string;
  serviceId: string;
  serviceName: string;
  connected: boolean;
  authState: string;
  health: string;
  verified: boolean;
  toolCount: number;
  autoExposedToolCount: number;
  source?: 'legacy-compatibility';
  liveRuntime?: boolean;
  error?: string;
  action?: string;
}

export interface LiveConnectorLookup {
  getConnector(id: string): { isConnected?: () => boolean; toolNames?: string[]; authType?: string } | undefined;
  lastConnectorAuthFailure?(id: string): number | undefined;
  isToolAvailable?(name: string): boolean;
  getTool?(name: string): unknown;
}

function uniqueIds(values: unknown[]): string[] {
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
}

// Registry availability can be granted by a different account of the same service.
export function accountRuntimeTools(record: any, names: string[], available: (name: string) => boolean): string[] {
  if (!record || isLegacyCompatibilityConnection(record)) return names.filter(available);
  const registered = new Set<string>(record.registeredTools ?? []);
  const granted = new Set<string>(record.availableTools ?? registered);
  return names.filter(name => registered.has(name) && granted.has(name) && available(name));
}

function storedToolCount(connection: any): number {
  if (Array.isArray(connection?.availableTools)) return connection.availableTools.length;
  if (Array.isArray(connection?.registeredTools)) return connection.registeredTools.length;
  return 0;
}

function isMcpRuntimeInvalid(mcpStatus?: ConnectionOpsMcpStatus): boolean {
  if (!mcpStatus) return false;
  return /401|unauthori[sz]ed|revoked|invalid token/i.test(String(mcpStatus.error || ''));
}

/** Resolve a live extension-runtime overlay for a legacy-compatibility stub. */
export function liveOverlayForConnection(
  connection: any,
  lookup: LiveConnectorLookup,
): ConnectionOpsLiveOverlay | undefined {
  const ids = uniqueIds([
    connection?.configuration?.connectorId,
    connection?.serviceId,
    connection?.pluginId,
  ]);
  for (const id of ids) {
    const connector = lookup.getConnector(id);
    if (!connector) {
      const failure = lookup.lastConnectorAuthFailure?.(id);
      if (failure && failure > (Date.parse(connection.updatedAt || '') || 0)) {
        return { connected: !!connection.authenticated, recentAuthFailure: true };
      }
      continue;
    }
    let connected = false;
    try {
      connected = connector.isConnected ? connector.isConnected() === true : !!connection.authenticated;
    } catch {
      connected = false;
    }
    const toolNames = Array.isArray(connector.toolNames) ? connector.toolNames : [];
    const registered = lookup.getTool
      ? toolNames.filter((name) => Boolean(lookup.getTool?.(name)))
      : toolNames;
    return {
      connected,
      toolCount: accountRuntimeTools(connection, registered, name => !lookup.isToolAvailable || lookup.isToolAvailable(name)).length,
      keyBacked: connector.authType === 'api_key',
      recentAuthFailure: (lookup.lastConnectorAuthFailure?.(id) || 0) > (Date.parse(connection.updatedAt || '') || 0),
    };
  }
  return undefined;
}

/**
 * Model-facing connection_ops list/status summary.
 *
 * Canonical v2 records keep the registered lifecycle gate. Legacy-compatibility
 * stubs were frozen with registered=false even when the live extension runtime
 * is connected, so those records overlay live connector status instead.
 */
export function summarizeConnectionOps(
  connection: any,
  options: {
    mcpStatus?: ConnectionOpsMcpStatus;
    live?: ConnectionOpsLiveOverlay;
  } = {},
): ConnectionOpsSummary {
  const isMcp = String(connection.adapterId || '').startsWith('mcp-') || !!connection.configuration?.mcpServerId;
  const runtimeInvalid = isMcp && isMcpRuntimeInvalid(options.mcpStatus);
  const offline = isMcp && 'mcpStatus' in options && options.mcpStatus?.status !== 'connected';
  const legacy = isLegacyCompatibilityConnection(connection);
  const liveKnown = !isMcp && typeof options.live?.connected === 'boolean';
  const liveConnected = liveKnown && options.live?.connected === true;
  // A canonical record keeps its stored lifecycle gate, but a live connector that
  // reports "not connected" (revoked or expired grant) outranks the stored state.
  // The connector overlay is matched by service id, so it only speaks for a canonical
  // record that the built-in connector runtime actually backs. That is decided from
  // the record's own adapter, never from whether an MCP status happens to exist:
  // MCP-backed and other adapters keep their stored state and are judged by mcpStatus.
  const canonicalLiveApplies = !legacy && liveKnown
    && String(connection?.adapterId || '') === 'connector-oauth';
  const liveRevoked = canonicalLiveApplies && !runtimeInvalid && !liveConnected
    && Boolean(connection?.enabled && connection?.authenticated);
  const connected = runtimeInvalid || offline
    ? false
    : legacy
      ? Boolean(connection?.enabled) && (liveKnown ? liveConnected : Boolean(connection?.authenticated))
      : Boolean(connection?.enabled && connection?.authenticated && connection?.registered) && !liveRevoked;

  const summary: ConnectionOpsSummary = {
    id: String(connection?.id || ''),
    serviceId: String(connection?.serviceId || ''),
    serviceName: String(connection?.serviceName || ''),
    connected,
    authState: runtimeInvalid || liveRevoked ? 'reauth_required' : String(connection?.authState || 'none'),
    health: runtimeInvalid || offline
      ? 'unavailable'
      : liveConnected
        ? 'healthy'
        : liveKnown
          ? 'unavailable'
          : String(connection?.health || 'unknown'),
    // A legacy stub has no stored verification, so the live runtime decides. A
    // canonical record must have passed verify AND still be live.
    verified: !connected
      ? false
      : legacy
        ? (liveKnown ? liveConnected : Boolean(connection?.verified))
        : Boolean(connection?.verified) && (!canonicalLiveApplies || liveConnected),
    toolCount: !connected ? 0 : liveKnown && typeof options.live?.toolCount === 'number' ? options.live.toolCount : storedToolCount(connection),
    autoExposedToolCount: connected && Array.isArray(connection?.exposedTools) ? connection.exposedTools.length : 0,
  };

  if (connected && liveKnown && options.live?.recentAuthFailure) {
    summary.verified = false;
    summary.health = 'degraded';
    summary.error = 'A recent tool call failed authentication. Check the account credentials.';
  }
  if (legacy) {
    if (options.live?.keyBacked) summary.verified = false;
    summary.source = 'legacy-compatibility';
    summary.liveRuntime = liveKnown;
  }
  if (runtimeInvalid) {
    summary.error = String(options.mcpStatus?.error || 'MCP runtime unavailable').slice(0, 240);
    summary.action = 'reauthenticate';
  }
  if (liveRevoked) {
    summary.error = 'The connector runtime reports this account is not connected.';
    summary.action = 'reauthenticate';
  }
  return summary;
}
