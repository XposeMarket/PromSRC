import { getGateway, gatewayDisplayName, gatewayFetchJson, loadGatewayCatalog } from './mobile-gateway-catalog.js';

function dialog(title, text, actions, field = '') {
  const node = document.createElement('dialog');
  node.className = 'ownership-dialog';
  node.setAttribute('aria-label', title);
  const add = (tag, value) => {
    const el = document.createElement(tag);
    el.textContent = value;
    node.append(el);
    return el;
  };
  add('h3', title);
  add('p', text);
  const input = field && add('input', '');
  if (input) { input.placeholder = field; input.setAttribute('aria-label', field); input.autocomplete = 'off'; input.spellcheck = false; }
  return new Promise(resolve => {
    let result;
    for (const [label, value] of actions) {
      const button = add('button', label);
      button.type = 'button';
      button.onclick = () => { if (input && !input.value.trim()) { input.focus(); return; } result = input ? input.value.trim() : value; node.close(); };
    }
    add('button', 'Close').onclick = () => node.close();
    node.onclose = () => { node.remove(); resolve(result); };
    document.body.append(node);
    node.showModal();
  });
}

export async function desktopOwnership(kind, subject, title, notify) {
  const { api } = await import('../api.js');
  const { gateway } = await api('/api/gateway/descriptor', { singleAttempt: true });
  if (!gateway?.gatewayId || new URL(gateway.origin).origin !== location.origin) throw Error('Open the owning computer directly.');
  return ownershipFlow(gateway.gatewayId, kind, subject, title, notify, gateway);
}

export async function ownershipFlow(source, kind, subject, title, notify, desktop) {
  const owner = desktop || getGateway(source);
  if (!owner || owner.legacy) throw Error('Refresh this gateway’s pairing before transferring.');
  if (new URL(owner.origin).origin !== location.origin) throw Error(`Open ${gatewayDisplayName(owner)} directly to transfer its chats.`);
  const key = `pm_handoff_v1:${JSON.stringify([source, kind, subject])}`;
  const request = async (id, action, data = {}) => {
    const path = `/api/ownership/${action}`;
    const opts = { method: 'POST', body: JSON.stringify(data), timeoutMs: 135000, redirect: 'error', cache: 'no-store' };
    if (desktop && id === source) return (await import('../api.js')).api(path, { ...opts, singleAttempt: true });
    return gatewayFetchJson(id, path, { ...opts, credentials: 'omit' });
  };
  const from = (action, data) => request(source, action, data);
  const saved = JSON.parse(localStorage.getItem(key) || 'null');
  const current = await from('lookup', { kind, subject });
  let plan = current.plan || saved;
  const recovering = Boolean(plan);
  if (plan && (plan.source !== source || plan.kind !== kind || plan.subject !== subject)) throw Error('Transfer identity changed.');
  if (!plan) {
    const choices = loadGatewayCatalog().filter(g => !g.legacy && g.gatewayId !== source && !g.revokedAt);
    if (!choices.length) {
      await dialog('Transfer ownership', 'On a phone paired with both computers, open this computer directly. Choose Transfer ownership from the project or chat menu. A remote worker alone cannot receive history.', []);
      return;
    }
    const dest = await dialog('Transfer ownership', `Move ${title} from ${gatewayDisplayName(owner)} to another computer.`, choices.map(g => [`${gatewayDisplayName(g)}\n${g.origin}`, g]));
    if (!dest) return;
    const [a, b] = await Promise.all([from('identity'), request(dest.gatewayId, 'identity')]);
    if (a.gateway !== source || b.gateway !== dest.gatewayId || a.version !== 2 || b.version !== 2) throw Error('Gateway changed or incompatible. Refresh pairing.');
    const preview = await from('preview', { source, kind, subject, destination: b.gateway });
    plan = preview.plan;
    if (plan.source !== source || plan.destination !== b.gateway || plan.kind !== kind || plan.subject !== subject) throw Error('Preview changed.');
    const folder = preview.needsFolder ? await dialog('Use an existing folder', `Enter the authorized folder on ${gatewayDisplayName(dest)}. Working files will not be copied or overwritten.`, [['Review transfer', true]], 'Destination folder') : '';
    if (preview.needsFolder && !folder) return;
    const confirmed = await dialog(title, `${gatewayDisplayName(owner)} → ${gatewayDisplayName(dest)}\n${dest.origin}\n\n${preview.chats} ${preview.chats === 1 ? 'chat' : 'chats'} · ${preview.records} records · ${(preview.bytes / 1048576).toLocaleString(undefined, { maximumFractionDigits: 2 })} MiB\n${folder || 'Destination workspace'}\n\nThe original becomes read-only. Jobs, permissions and credentials stay here. Choose the model and work computer again there. Compare this code on the receiving computer: ${plan.digest.slice(0, 12)}`, [['Transfer ownership', true]]);
    if (!confirmed) return;
    notify(`Approve ${plan.digest.slice(0, 12)} on ${gatewayDisplayName(dest)}.`);
    await request(b.gateway, 'authorize', { plan, confirm: plan.digest, peerKey: a.publicKey, folder });
    await from('authorize', { plan, confirm: plan.digest, peerKey: b.publicKey });
    localStorage.setItem(key, JSON.stringify(plan));
  }
  const to = (action, data) => request(plan.destination, action, { plan, ...data });
  const name = gatewayDisplayName(getGateway(plan.destination)) || 'the receiving computer';
  let status = await from('status', { plan });
  if (status.phase === 'forwarded') { localStorage.removeItem(key); notify(`Read-only here. Open ${name}.`); return; }
  if (recovering && !['retired','cancelled'].includes(status.phase)) {
    const decision = await dialog('Transfer paused', `Continue moving ${title} to ${name}, or cancel to keep working here.`, [['Resume transfer', 'resume'], ['Cancel transfer', 'cancel']]);
    if (!decision) return;
    if (decision === 'cancel') status = await from('cancel', { plan });
  }
  if (status.phase === 'cancelled') {
    await to('discard', { signature: status.signature });
    localStorage.removeItem(key); notify('Transfer cancelled.'); return;
  }
  if (status.phase !== 'retired') {
    const payload = await from('start', { plan });
    const { signature, needsFolder, hashes } = payload;
    const { missing } = await to('receive', payload);
    let count = hashes.length - missing.length;
    for (const index of missing) {
      const { data } = await from('part', { plan, index });
      await to('upload', { signature, index, data });
      if (++count % 10 === 0) notify(`Transferring to ${name} · ${Math.round(count * 100 / hashes.length)}%`);
    }
    const prepared = await to('prepare', { signature, needsFolder });
    status = await from('retire', { plan, signature: prepared.signature });
  }
  let active;
  try { active = await to('activate', { signature: status.signature }); }
  catch (error) {
    await dialog('Finish transfer', `${error.message}\n\nThe original is read-only. Reconnect ${name} and restore access to the approved folder, then choose Transfer ownership here again. It’s safe to retry.`, []);
    return;
  }
  try { await from('ack', { plan, signature: active.signature }); }
  catch {
    await dialog('Transfer complete', `Open ${name} to continue. The original is read-only. Choose Transfer ownership here again when connected to confirm delivery.`, []);
    return;
  }
  localStorage.removeItem(key);
  notify(`Transferred to ${name}. The original is read-only.`);
}
