/**
 * model-route-choices.js — "provider/model" choices for forms that store one
 * model route string: the desktop and mobile schedule editors ("Runs on").
 *
 * Reuses the agent picker's provider catalog, credential filter and model lists,
 * so the choices match the Subagents/Teams pickers. Kept out of
 * agent-model-picker.js because that module ships in the mobile chat bundle.
 */
import { escHtml } from '../utils.js';
import { fetchCredentialedModelProviderIds, filterCredentialedProviderCatalogItems } from './model-provider-credentials.js';
import { formatModelDisplayName } from '../model-display.js';
import { BUILTIN_PROVIDER_LABELS, fetchProviderCatalog, providerModelIds } from './agent-model-picker.js';

/** Model choices grouped by connected provider: [{ providerId, label, models: [{ value, label }] }]. */
export async function loadModelRouteChoices() {
  const [catalog] = await Promise.all([fetchProviderCatalog(false), fetchCredentialedModelProviderIds()]);
  return filterCredentialedProviderCatalogItems(catalog || [])
    .map((p) => ({
      providerId: p.id,
      label: p.name || BUILTIN_PROVIDER_LABELS[p.id] || p.id,
      models: providerModelIds(p.id).map((m) => ({ value: `${p.id}/${m}`, label: formatModelDisplayName(m, p.id) })),
    }))
    .filter((group) => group.models.length);
}

/** "xai/grok-4.6" -> "Grok 4.6"; '' -> ''. */
export function formatModelRouteLabel(value) {
  const raw = String(value || '').trim();
  const slash = raw.indexOf('/');
  const model = slash > 0 ? raw.slice(slash + 1) : raw;
  return model ? formatModelDisplayName(model, slash > 0 ? raw.slice(0, slash) : '') : '';
}

/**
 * <option> list: a default ("Same as main chat") first, then one optgroup per
 * provider. A saved value that is not in the list (provider disconnected, or a
 * model missing from the static list) stays selectable so saving never drops it.
 */
export function modelRouteOptionsHtml(groups, current = '', defaultLabel = 'Same as main chat') {
  const value = String(current || '').trim();
  const known = (groups || []).some((group) => group.models.some((m) => m.value === value));
  const option = (v, label, selected) => `<option value="${escHtml(v)}"${selected ? ' selected' : ''}>${escHtml(label)}</option>`;
  let html = option('', defaultLabel, !value);
  if (value && !known) html += option(value, `${formatModelRouteLabel(value) || value} (current)`, true);
  for (const group of groups || []) {
    html += `<optgroup label="${escHtml(group.label)}">${group.models.map((m) => option(m.value, m.label, m.value === value)).join('')}</optgroup>`;
  }
  return html;
}
