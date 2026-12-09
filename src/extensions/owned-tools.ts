/**
 * Tools a connector plugin owns at runtime: its manifest declaration plus every
 * tool the installed plugin actually registered under its own namespace (the
 * runtime registry derives that ownership, see derivedConnectorFor). Used by the
 * connection planner and the api-key adapter so a code plugin's manifest does
 * not have to repeat every tool name to get connected, gated and verified.
 * Bundled connectors resolve to exactly their declared list.
 */
import { getDeclaredExtensionTools } from './tool-contracts.js';

export function getOwnedExtensionTools(descriptor: any): string[] {
  const declared = getDeclaredExtensionTools(descriptor);
  const id = String(descriptor?.id || '').trim();
  if (!id || descriptor?.kind !== 'connector' || (descriptor?.trustLevel || 'bundled') === 'bundled') return declared;
  let registered: string[] = [];
  try {
    // Lazy: the runtime registry imports connection modules that import this file.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { getExtensionRuntimeRegistry } = require('./runtime-registry') as typeof import('./runtime-registry');
    registered = getExtensionRuntimeRegistry().listTools()
      .filter((tool) => tool.extensionId === id && String((tool as { connectorId?: string }).connectorId || '') === id)
      .map((tool) => tool.name);
  } catch {
    registered = [];
  }
  return [...new Set([...declared, ...registered])].sort();
}
