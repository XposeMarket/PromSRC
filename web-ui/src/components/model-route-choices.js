/**
 * model-route-choices.js — Provider → Model → Reasoning selectors for forms that
 * store one model route ("provider/model") plus a reasoning level: the desktop
 * and mobile schedule editors ("Runs on").
 *
 * Reuses the agent picker's provider catalog, credential filter and model lists,
 * so the choices match the Subagents/Teams pickers, and reasoning-capabilities.js
 * for the levels each model offers. Kept out of agent-model-picker.js because
 * that module ships in the mobile chat bundle.
 */
import { escHtml } from '../utils.js';
import { fetchCredentialedModelProviderIds, filterCredentialedProviderCatalogItems } from './model-provider-credentials.js';
import { formatModelDisplayName } from '../model-display.js';
import { BUILTIN_PROVIDER_LABELS, fetchProviderCatalog, providerModelIds } from './agent-model-picker.js';
import { effortOptions, formatReasoningSelectorLabel } from '../reasoning-capabilities.js';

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

function splitRoute(value) {
  const raw = String(value || '').trim();
  const slash = raw.indexOf('/');
  return slash > 0 ? { provider: raw.slice(0, slash), model: raw.slice(slash + 1) } : { provider: '', model: '' };
}

/** "xai/grok-4.6" -> "Grok 4.6"; '' -> ''. */
export function formatModelRouteLabel(value) {
  const { provider, model } = splitRoute(value);
  return model ? formatModelDisplayName(model, provider) : '';
}

/** "xai/grok-4.6" + "xhigh" -> "Grok 4.6 · Extra High"; no route -> ''. */
export function formatModelRouteSummary(route, reasoning = '') {
  const label = formatModelRouteLabel(route);
  if (!label) return '';
  const { provider, model } = splitRoute(route);
  const effort = String(reasoning || '').trim();
  return effort ? `${label} · ${formatReasoningSelectorLabel(effort, provider, model)}` : label;
}

/**
 * Wires three <select>s (provider, model, reasoning). While Provider is on the default
 * ("Same as main chat" / "Agent's own model") the `detail` elements are hidden and the
 * picker stores nothing. Picking a provider selects its first model; changing the model
 * keeps the reasoning level only if the new model offers it.
 *
 * State lives here, not in the DOM, so a save before the catalog loads keeps the saved
 * route, and a saved provider or model that is no longer listed stays selected. A stored
 * value that is not "provider/model" (the schedule tools accept a bare model name) stays
 * selected as "(current)" and is returned unchanged until the user picks something else.
 * Levels leave out 'none' (see schedule-reasoning.ts: the chat path cannot deliver it).
 *
 * Returns { route(), reasoning(), set(route, reasoning), setChoices(groups), setDefaultLabel(label) }.
 */
export function bindModelRoutePicker({ provider, model, reasoning, detail = [] }, { route = '', effort = '', groups = null, defaultLabel = 'Same as main chat' } = {}) {
  let choices = Array.isArray(groups) ? groups : [];
  let loaded = Array.isArray(groups);
  let defLabel = defaultLabel;
  const LEGACY = '__current__';
  let providerId = '';
  let modelId = '';
  let level = '';
  let legacy = ''; // a stored value that is not provider/model, kept as is
  const option = (value, label, selected) => `<option value="${escHtml(value)}"${selected ? ' selected' : ''}>${escHtml(label)}</option>`;
  const groupFor = (id) => choices.find((group) => group.providerId === id);
  const modelsFor = (id) => (groupFor(id)?.models || []).map((m) => ({ id: m.value.slice(id.length + 1), label: m.label }));
  const levelsFor = () => (providerId && modelId ? effortOptions(providerId, modelId, false).filter((value) => value !== 'none') : []);

  const render = () => {
    if (!provider || !model || !reasoning) return;
    if (legacy) {
      provider.innerHTML = option('', defLabel, false) + option(LEGACY, `${legacy} (current)`, true)
        + choices.map((group) => option(group.providerId, group.label, false)).join('');
      for (const el of detail) if (el) el.style.display = 'none';
      model.innerHTML = '';
      reasoning.innerHTML = '';
      return;
    }
    let html = option('', defLabel, !providerId);
    if (providerId && !groupFor(providerId)) {
      const name = BUILTIN_PROVIDER_LABELS[providerId] || providerId;
      html += option(providerId, loaded ? `${name} (not connected)` : name, true);
    }
    html += choices.map((group) => option(group.providerId, group.label, group.providerId === providerId)).join('');
    provider.innerHTML = html;
    for (const el of detail) if (el) el.style.display = providerId ? '' : 'none';
    if (!providerId) {
      model.innerHTML = '';
      reasoning.innerHTML = '';
      return;
    }
    const models = modelsFor(providerId);
    let modelHtml = '';
    if (modelId && !models.some((m) => m.id === modelId)) modelHtml += option(modelId, `${formatModelDisplayName(modelId, providerId)}${loaded ? ' (current)' : ''}`, true);
    modelHtml += models.map((m) => option(m.id, m.label, m.id === modelId)).join('');
    model.innerHTML = modelHtml;
    const levels = levelsFor();
    reasoning.innerHTML = levels.length
      ? option('', 'Default', !level) + levels.map((value) => option(value, formatReasoningSelectorLabel(value, providerId, modelId), value === level)).join('')
      : option('', 'Not adjustable', true);
    reasoning.disabled = !levels.length;
  };
  const fitLevel = () => { if (level && !levelsFor().includes(level)) level = ''; };

  provider?.addEventListener('change', () => {
    if (provider.value === LEGACY) return;
    legacy = '';
    providerId = provider.value;
    modelId = providerId ? (modelsFor(providerId)[0]?.id || '') : '';
    fitLevel();
    render();
  });
  model?.addEventListener('change', () => {
    modelId = model.value;
    fitLevel();
    render();
  });
  reasoning?.addEventListener('change', () => { level = reasoning.value; });

  const api = {
    route: () => legacy || (providerId && modelId ? `${providerId}/${modelId}` : ''),
    reasoning: () => (!legacy && providerId && modelId ? level : ''),
    set(nextRoute, nextEffort) {
      ({ provider: providerId, model: modelId } = splitRoute(nextRoute));
      legacy = providerId ? '' : String(nextRoute || '').trim();
      level = String(nextEffort || '').trim().toLowerCase();
      fitLevel(); // a stored level this model no longer offers is not applied at run time either
      render();
    },
    setChoices(nextGroups) {
      choices = Array.isArray(nextGroups) ? nextGroups : [];
      loaded = true;
      render();
    },
    setDefaultLabel(label) {
      defLabel = label;
      render();
    },
  };
  api.set(route, effort);
  return api;
}
