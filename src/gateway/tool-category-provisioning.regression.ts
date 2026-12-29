import assert from 'node:assert/strict';
import { filterToolDefinitionsForWorkspaceMode } from '../runtime/workspace-tool-mode';
import { buildTools } from './tool-builder';
import { preserveActivatedToolCategoriesForTurnOverride as turnCategories } from './tool-category-provisioning';
import {
  TOOL_CATEGORY_REPRESENTATIVE_TOOLS,
  verifyToolCategorySurface,
} from './tool-category-provisioning';

const deps = {
  getMCPManager: () => ({ getAllTools: () => [] }),
  skipDynamicExtensionTools: true,
};

const external = buildTools(deps as any, new Set(['external_apps']));
assert.ok(verifyToolCategorySurface('external_apps', external).ok);
const refreshed = new Set<string>();
const nextRound = buildTools(deps, turnCategories(refreshed, false, true));
assert.ok(verifyToolCategorySurface('external_apps', nextRound).ok, 'same turn survives lost session cache');
assert.ok(!buildTools(deps, turnCategories(refreshed, false)).some(t => t.function.name === 'x_posts'), 'no carry into a new turn');
assert.deepEqual(verifyToolCategorySurface('external_apps', external.filter(t => t.function.name !== 'x_posts'), { unboundedTools: external }).missingTools, ['x_posts']);

const categories = [
  'browser_automation',
  'desktop_automation',
  'workspace_write',
  'agents_and_teams',
  'media_assets',
  'media_generation',
] as const;

// Every representative must be a real model-facing tool. creative_basic once
// listed a schema-hidden raw name, so that category could never be activated.
const coreToolNames = new Set(buildTools(deps as any, new Set<string>()).map((tool: any) => String(tool.function.name)));
for (const [category, representatives] of Object.entries(TOOL_CATEGORY_REPRESENTATIVE_TOOLS)) {
  if (category === 'prometheus_source_read' || category === 'prometheus_source_write') continue; // dev builds only
  const built = new Set(buildTools(deps as any, new Set<string>([category])).map((tool: any) => String(tool.function.name)));
  for (const name of representatives || []) {
    assert.ok(built.has(name), `${category}: representative tool ${name} must be on the built surface`);
  }
}

// Core diet: rare admin tools ride with their category, not on every model call.
assert.equal(coreToolNames.has('update_heartbeat'), false, 'update_heartbeat is not core');
assert.equal(coreToolNames.has('business_context_mode'), false, 'business_context_mode is not core');
assert.ok(buildTools(deps as any, new Set<string>(['automation_scheduling'])).some((tool: any) => tool.function.name === 'update_heartbeat'));
assert.ok(buildTools(deps as any, new Set<string>(['automations'])).some((tool: any) => tool.function.name === 'update_heartbeat'));
assert.ok(buildTools(deps as any, new Set<string>(['business'])).some((tool: any) => tool.function.name === 'business_context_mode'));

const coreSurface = buildTools(deps, new Set());
const coreNames = new Set(coreSurface.map((tool: any) => tool?.function?.name));
assert.equal(coreNames.has('request_tool_category'), true, 'core surface must retain request_tool_category');

const reports = categories.map((category) => {
  const before = verifyToolCategorySurface(category, coreSurface, { unboundedTools: coreSurface });
  assert.equal(before.ok, false, category + ': category must not be provisioned on the core-only surface');

  const activatedSurface = buildTools(deps, new Set([category]));
  const provisioned = verifyToolCategorySurface(category, activatedSurface, {
    unboundedTools: activatedSurface,
  });
  assert.equal(
    provisioned.ok,
    true,
    category + ': activated surface did not contain representatives: ' + JSON.stringify(provisioned),
  );

  const expected = TOOL_CATEGORY_REPRESENTATIVE_TOOLS[category]?.[0];
  assert.ok(expected, category + ': representative tool mapping is required');
  const providerMissingOne = activatedSurface.filter((tool: any) => tool?.function?.name !== expected);
  const failed = verifyToolCategorySurface(category, providerMissingOne, {
    unboundedTools: activatedSurface,
  });
  assert.equal(failed.ok, false, category + ': missing provider tool must fail closed');

  // Model-facing same-turn transition: the activation card is emitted only
  // after the next provider surface contains a representative tool.
  let active = new Set<string>();
  let activationCardEmitted = false;
  const requestCategory = (surface: any[]): void => {
    active = new Set([category]);
    const verification = verifyToolCategorySurface(category, surface, {
      unboundedTools: activatedSurface,
    });
    if (!verification.ok) {
      active.delete(category);
      return;
    }
    activationCardEmitted = true;
  };
  requestCategory(providerMissingOne);
  assert.equal(active.has(category), false, category + ': failed request must roll back activation');
  assert.equal(activationCardEmitted, false, category + ': failed request must not emit an activation card');
  requestCategory(activatedSurface);
  assert.equal(active.has(category), true, category + ': successful request must retain activation');
  assert.equal(activationCardEmitted, true, category + ': successful request must emit activation evidence');

  return {
    category,
    coreToolCount: coreSurface.length,
    activatedToolCount: activatedSurface.length,
    representativeTools: provisioned.representativeTools,
    failureReason: failed.reason,
  };
});

// terminal-first is a supported workspace mode, not a failed provisioning
// state. It intentionally hides the native file wrappers while retaining the
// command runner used to start and inspect bounded processes.
const terminalFirstWorkspaceSurface = filterToolDefinitionsForWorkspaceMode(
  buildTools(deps, new Set(['workspace_write'])),
  'terminal-first',
);
const terminalFirstWorkspace = verifyToolCategorySurface('workspace_write', terminalFirstWorkspaceSurface, {
  unboundedTools: terminalFirstWorkspaceSurface,
  workspaceMode: 'terminal-first',
});
assert.equal(terminalFirstWorkspace.ok, true, 'terminal-first workspace mode should provision workspace_run');
assert.deepEqual(terminalFirstWorkspace.representativeTools, ['workspace_run']);
assert.equal(
  verifyToolCategorySurface('workspace_write', terminalFirstWorkspaceSurface, { unboundedTools: terminalFirstWorkspaceSurface }).ok,
  false,
  'native workspace mode must still require the full read/edit/run surface',
);

// Brain Thought/Dream runs can explicitly restore the native surface without
// changing the terminal-first default used by ordinary Prometheus/subagent
// turns.
const brainNativeWorkspaceSurface = buildTools(
  deps,
  new Set(['workspace_write']),
  { allowNativeWorkspaceTools: true },
);
const brainNativeWorkspace = verifyToolCategorySurface('workspace_write', brainNativeWorkspaceSurface, {
  unboundedTools: brainNativeWorkspaceSurface,
  workspaceMode: 'prometheus',
});
assert.equal(brainNativeWorkspace.ok, true, 'scoped Brain workspace mode should expose native tools');
assert.deepEqual(brainNativeWorkspace.representativeTools, ['workspace_edit', 'workspace_run', 'workspace_read']);

// A request-scoped allowlist is also an intentional surface profile. The
// terminal benchmark activates workspace_write but only asks the provider for
// request_tool_category + workspace_run; verification must validate that
// allowed category subset instead of requiring filtered-out file wrappers.
const requestFilteredTerminalSurface = buildTools(deps, new Set(['workspace_write']))
  .filter((tool: any) => ['request_tool_category', 'workspace_run'].includes(tool?.function?.name));
const requestFilteredTerminal = verifyToolCategorySurface('workspace_write', requestFilteredTerminalSurface, {
  unboundedTools: requestFilteredTerminalSurface,
  requestFilter: ['request_tool_category', 'workspace_run'],
  workspaceMode: 'prometheus',
});
assert.equal(requestFilteredTerminal.ok, true, 'request filter should allow a workspace_run-only category surface');
assert.deepEqual(requestFilteredTerminal.representativeTools, ['workspace_run']);
assert.equal(
  verifyToolCategorySurface('workspace_write', requestFilteredTerminalSurface, {
    unboundedTools: requestFilteredTerminalSurface,
    workspaceMode: 'prometheus',
  }).ok,
  false,
  'the same partial native surface must fail without an explicit request filter',
);

console.log(JSON.stringify({
  categories: reports,
  sameTurnSurfaceRefresh: true,
  activationCardAfterProvisioningOnly: true,
  terminalFirstWorkspaceMode: {
    representativeTools: terminalFirstWorkspace.representativeTools,
    provisioned: terminalFirstWorkspace.ok,
  },
  brainNativeWorkspaceMode: {
    representativeTools: brainNativeWorkspace.representativeTools,
    provisioned: brainNativeWorkspace.ok,
  },
  requestFilteredTerminal: {
    representativeTools: requestFilteredTerminal.representativeTools,
    provisioned: requestFilteredTerminal.ok,
  },
}, null, 2));
