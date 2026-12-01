import type { ExtensionDescriptor } from './types.js';
import { API_PLUGIN_ID, apiPluginToolName } from './api-plugin/api-spec.js';

/**
 * Canonical declared tool surface for an extension.
 *
 * Newer manifests may use `contracts.tools`; older bundled connectors still
 * use `ownership.tools`. An explicitly present contracts.tools array wins,
 * including an explicit empty array. Keeping this rule in one place prevents
 * the connection planner, runtime registry, and consistency checks from
 * silently disagreeing about which tools a connector owns.
 */
export function getDeclaredExtensionTools(
  descriptor: (Pick<ExtensionDescriptor, 'contracts' | 'ownership'> & Partial<Pick<ExtensionDescriptor, 'id' | 'api'>>) | null | undefined,
): string[] {
  const declared = Array.isArray(descriptor?.contracts?.tools)
    ? descriptor!.contracts!.tools
    : descriptor?.ownership?.tools;

  const tools = Array.isArray(declared) ? declared.map((tool) => String(tool || '').trim()).filter(Boolean) : [];
  // A manifest `api` block always owns its generated request tool, declared or not.
  if (descriptor?.api && API_PLUGIN_ID.test(String(descriptor.id || ''))) tools.push(apiPluginToolName(descriptor.id!));
  return [...new Set(tools)];
}
