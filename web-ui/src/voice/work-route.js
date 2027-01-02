import { voiceRouting } from './chat-work.js';
const endpoint = '/api/voice/work-route';

// The same editor is mounted in both Settings pages and both call surfaces.
// Saving this preference never invokes a voice device or chat-model setter.
export async function mountSpokenModel(host, request, sessionId) {
  if (!host || !request) return;
  const token = host.loadToken = Symbol();
  let state;
  try { state = await request(endpoint); } catch { return; }
  if (!state?.enabled || host.loadToken !== token) return;
  const { models, route } = state;
  host.hidden = false;
  host.innerHTML = `<label>Model for spoken requests<select data-mode><option value="chat">Use this chat’s model</option><option value="custom">Choose another model</option></select></label>
    <label hidden>Provider<select data-provider></select></label>
    <label hidden>Model<select data-model></select></label>
    <label hidden>Reasoning<select data-effort></select></label>
    <label hidden>Speed<select data-speed><option value="standard">Standard</option><option value="fast">Fast</option></select></label>
    <small hidden>Fast can use more of your plan or cost extra.</small>
    <button type="button" class="pm-btn" hidden>Save spoken model</button><span role="status"></span>`;
  const [mode, provider, model, effort, speed] = host.querySelectorAll('select');
  const save = host.querySelector('button');
  const status = host.querySelector('[role=status]');
  const choices = (select, values, selected) => {
    select.replaceChildren(...values.map(value => new Option(value || 'Default', value)));
    select.value = selected || '';
  };
  mode.value = route ? 'custom' : 'chat';
  choices(provider, ['', ...new Set(models.map(row => row.providerId))], route?.providerId);
  provider.options[0].text = 'Select provider';
  function refresh(source) {
    const custom = mode.value === 'custom';
    if (!source || source === provider || source === mode) {
      choices(model, ['', ...models.filter(row => row.providerId === provider.value).map(row => row.model)], route?.providerId === provider.value ? route.model : '');
      model.options[0].text = 'Select model';
    }
    const choice = models.find(row => row.providerId === provider.value && row.model === model.value);
    if (source !== speed && source !== effort) {
      const saved = choice && route?.providerId === choice.providerId && route.model === choice.model;
      choices(effort, ['', ...(choice?.efforts || [])], saved ? route.reasoningEffort : '');
      speed.value = saved && choice.fast ? route.speed : 'standard';
    }
    provider.parentElement.hidden = !custom;
    model.parentElement.hidden = !custom || !provider.value;
    effort.parentElement.hidden = !custom || !choice?.efforts.length;
    speed.parentElement.hidden = !custom || !choice?.fast;
    host.querySelector('small').hidden = !custom || speed.value !== 'fast';
    save.hidden = !source || !state.canChange;
    save.disabled = custom && !choice;
    status.textContent = !state.canChange ? 'Change on an owner device.' : custom && !models.length ? 'Connect a chat provider in Settings.'
      : !source && route && !choice ? 'Saved model unavailable. Choose another or use this chat.' : '';
  }
  for (const select of host.querySelectorAll('select')) {
    select.disabled = !state.canChange;
    select.onchange = () => refresh(select);
  }
  const routing = document.createElement('label');
  routing.innerHTML = 'Codex routing · next call on this device<select data-routing><option value="chat">Chat-first</option><option value="smart">Smart · quick reads</option><option value="conversation">Conversation only</option></select>';
  const choice = routing.querySelector('select');
  choice.value = voiceRouting();
  choice.onchange = () => {
    try { localStorage.setItem('pm.codex.routing', choice.value); }
    catch { choice.value = voiceRouting(); status.textContent = 'Device storage unavailable.'; }
  };
  host.prepend(routing);
  refresh();
  if (sessionId && !route) {
    request(`/api/sessions/${encodeURIComponent(sessionId)}/model-route`).then(data => {
      const effective = data?.chatModelRoute?.effective;
      if (effective && mode.value === 'chat' && !status.textContent && save.hidden) status.textContent = `${effective.providerId} · ${effective.model}`;
    }).catch(() => {});
  }
  save.onclick = async () => {
    const selected = mode.value === 'chat' ? null : { providerId: provider.value, model: model.value, reasoningEffort: effort.value || undefined, speed: speed.value };
    save.disabled = true;
    try {
      const next = await request(endpoint, { method: 'PUT', body: JSON.stringify({ expectedRevision: state.revision, route: selected }) });
      if (!next?.revision) throw Error('Save not confirmed. Reopen Voice settings.');
      if (host.loadToken === token) await mountSpokenModel(host, request, sessionId);
    } catch (error) { status.textContent = error.message || 'Reopen Voice settings and try again.'; save.disabled = false; }
  };
}
