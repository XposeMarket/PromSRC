import {
  isToolAvailableForManifestCategory,
  normalizeManifestToolCategory,
  type ToolCategoryId,
} from '../runtime/tool-category-manifest';
import type { WorkspaceToolMode } from '../runtime/workspace-tool-mode';

/**
 * Representative provider-facing tools used to prove that a category really
 * made it through the final tool surface.  These are intentionally small and
 * stable: the check is about provisioning, not about enumerating a category.
 */
export const TOOL_CATEGORY_REPRESENTATIVE_TOOLS: Readonly<Partial<Record<ToolCategoryId, readonly string[]>>> = Object.freeze({
  browser_automation: ['browser_session', 'browser_observe', 'browser_act'],
  desktop_automation: ['desktop_screen', 'desktop_apps', 'desktop_input'],
  agents_and_teams: ['agent_ops', 'agent_chat_ops'],
  prometheus_source_read: ['read_source', 'read_dev_sources'],
  prometheus_source_write: ['prom_apply_dev_changes'],
  workspace_write: ['workspace_edit', 'workspace_run', 'workspace_read'],
  advanced_memory: ['memory_read_record', 'memory_review_claims'],
  media_assets: ['download_media', 'analyze_image'],
  media_generation: ['media_generate', 'video_project', 'game_project'],
  automations: ['schedule_job', 'task_control'],
  automation_scheduling: ['schedule_job'],
  automation_tasks: ['task_control'],
  automation_recovery: ['prometheus_request_ops'],
  automation_sessions: ['prometheus_thread_ops'],
  runtime_admin: ['diagnostic_packet'],
  external_apps: ['x_search_ops', 'x_posts'],
  integration_admin: ['connection_ops'],
  proposal_admin: ['write_proposal'],
  composite_tools: ['list_composites'],
  // switch_creative_mode is an action on the creative_project wrapper now; the
  // raw name is schema-hidden, so requiring it rejected every activation.
  creative_basic: ['creative_project', 'creative_scene'],
  creative_image: ['creative_image_ops'],
  creative_video: ['creative_video_ops'],
  creative_hyperframes: ['creative_hyperframes_ops'],
  creative_quality: ['creative_quality_ops'],
  // Skill inspection is an action on the model-facing skill_ops wrapper, not
  // a standalone provider function. Verify the callable wrapper here; the
  // executor validates the action inside its arguments.
  skills: ['skill_ops'],
  model_management: ['get_agent_models'],
  business: ['list_entities'],
});

/**
 * Preserve session/turn category activation when a model switch creates a
 * turn-scoped tool-build override. The override is still useful for adding
 * model-specific requirements (currently browser vision), but it must not
 * silently replace categories the previous provider iteration activated.
 */
export function preserveActivatedToolCategoriesForTurnOverride(
  activeCategories: Iterable<string> | undefined,
  browserVisionModeActive: boolean,
  verifiedExternalApps = false,
): Set<string> {
  const categories = new Set<string>(activeCategories || []);
  if (verifiedExternalApps) categories.add('external_apps');
  if (browserVisionModeActive) {
    categories.add('browser_automation');
    categories.add('browser');
  }
  return categories;
}

export interface ToolCategorySurfaceVerification {
  category: string;
  ok: boolean;
  representativeTools: string[];
  missingTools: string[];
  actualCategoryTools: string[];
  unboundedCategoryTools: string[];
  providerCapped: boolean;
  filteredByRequest: boolean;
  reason: string;
}

function representativeToolsForCategory(
  rawCategory: unknown,
  workspaceMode?: WorkspaceToolMode,
  unboundedNames: string[] = [],
  requestFilter: readonly string[] = [],
): string[] {
  const category = normalizeCategory(rawCategory);
  const configuredRepresentatives = category === 'workspace_write' && workspaceMode === 'terminal-first'
    ? ['workspace_run']
    : category
      ? [...(TOOL_CATEGORY_REPRESENTATIVE_TOOLS[category] || [])]
      : [];
  // terminal-first intentionally hides the native file wrappers. The command
  // runner remains the callable workspace surface in that mode, so requiring
  // workspace_read/workspace_edit here would reject a valid activation before
  // the model can use workspace_run to start or inspect a process.
  if (!category || requestFilter.length === 0) return configuredRepresentatives;

  const filterMatches = (name: string): boolean => requestFilter.some((pattern) => (
    pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern
  ));
  const filteredConfigured = configuredRepresentatives.filter(filterMatches);
  const exactFilteredCategoryTools = requestFilter.filter((name) => (
    !name.includes('*') && isToolAvailableForManifestCategory(name, category)
  ));
  const explicitRepresentatives = Array.from(new Set([
    ...filteredConfigured,
    ...exactFilteredCategoryTools,
  ]));
  if (explicitRepresentatives.length > 0) return explicitRepresentatives;

  // Prefix filters can intentionally select a category subset without naming
  // one of its stable representatives. Use the filtered pre-cap surface to
  // prove that at least one callable category tool survived that profile.
  const visibleFilteredCategoryTools = unboundedNames.filter((name) => (
    filterMatches(name) && isToolAvailableForManifestCategory(name, category)
  ));
  return visibleFilteredCategoryTools.length > 0
    ? visibleFilteredCategoryTools.slice(0, 2)
    : configuredRepresentatives;
}

function toolName(tool: any): string {
  return String(tool?.function?.name || tool?.name || '').trim();
}

function uniqueNames(tools: any[]): string[] {
  return Array.from(new Set((tools || []).map(toolName).filter(Boolean)));
}

function normalizeCategory(raw: unknown): ToolCategoryId | null {
  return normalizeManifestToolCategory(raw);
}

/**
 * Verify the surface that will actually be sent to the provider.
 *
 * `unboundedTools` is the surface immediately before provider caps and
 * request-scoped filtering. Keeping it optional lets callers explain whether
 * a missing representative was absent from the builder or removed later.
 */
export function verifyToolCategorySurface(
  rawCategory: unknown,
  providerTools: any[],
  options: {
    unboundedTools?: any[];
    requestFilterActive?: boolean;
    requestFilter?: readonly string[];
    workspaceMode?: WorkspaceToolMode;
  } = {},
): ToolCategorySurfaceVerification {
  const category = normalizeCategory(rawCategory) || String(rawCategory || '').trim();
  const providerNames = uniqueNames(providerTools);
  const unboundedNames = uniqueNames(options.unboundedTools || providerTools);
  const requestFilter = Array.from(new Set((options.requestFilter || [])
    .map((pattern) => String(pattern || '').trim())
    .filter(Boolean)));
  const configuredRepresentatives = representativeToolsForCategory(
    rawCategory,
    options.workspaceMode,
    unboundedNames,
    requestFilter,
  );
  const representativeTools = configuredRepresentatives.length > 0
    ? configuredRepresentatives
    : unboundedNames.filter((name) => isToolAvailableForManifestCategory(name, category as ToolCategoryId)).slice(0, 2);
  const missingTools = representativeTools.filter((name) => !providerNames.includes(name));
  const actualCategoryTools = providerNames.filter((name) => isToolAvailableForManifestCategory(name, category as ToolCategoryId));
  const unboundedCategoryTools = unboundedNames.filter((name) => isToolAvailableForManifestCategory(name, category as ToolCategoryId));
  const providerCapped = unboundedNames.length > providerNames.length;
  const filteredByRequest = options.requestFilterActive === true || requestFilter.length > 0;
  const ok = representativeTools.length > 0 && missingTools.length === 0;

  let reason = 'provisioned';
  if (!representativeTools.length) {
    reason = 'no_expected_tools_available';
  } else if (missingTools.length > 0) {
    const removedAfterBuild = missingTools.every((name) => unboundedNames.includes(name));
    const excludedByRequestFilter = requestFilter.length > 0 && missingTools.every((name) => !requestFilter.some((pattern) => (
      pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern
    )));
    if ((removedAfterBuild && filteredByRequest) || excludedByRequestFilter) reason = 'request_filter_removed_expected_tools';
    else if (removedAfterBuild && providerCapped) reason = 'provider_cap_removed_expected_tools';
    else reason = 'builder_surface_missing_expected_tools';
  }

  return {
    category,
    ok,
    representativeTools,
    missingTools,
    actualCategoryTools,
    unboundedCategoryTools,
    providerCapped,
    filteredByRequest,
    reason,
  };
}

export function formatToolCategoryProvisioningFailure(
  verification: ToolCategorySurfaceVerification,
): string {
  const missing = verification.missingTools.length > 0
    ? ` Missing: ${verification.missingTools.join(', ')}.`
    : '';
  return `Tool category "${verification.category}" failed to provision (${verification.reason}).${missing} The category was not made callable for this provider turn.`;
}
