// Load persistence only after a drag actually changes the order.
import { mobileGatewayFetch } from './mobile-api.js';
import { getGateway, gatewayFetchJson, parseTargetNamespacedId } from './mobile-gateway-catalog.js';

export function projectOrderPayload(ids, projectId, gatewayId, parseId) {
  const raw = id => {
    const target = parseId(id);
    if ((target?.gatewayId || '') !== gatewayId) throw new Error('Reorder projects on one computer at a time.');
    return target?.targetId || id;
  };
  return { ids: ids.map(raw), projectId: projectId ? raw(projectId) : undefined };
}

// Keep untouched slots (including other pins) when an ordered subset arrives.
export function applyProjectOrder(snapshot, { ids, projectId }) {
  const rows = projectId ? snapshot?.find(p => p.id === projectId)?.sessions : snapshot;
  if (!rows) return;
  const byId = new Map(rows.map(row => [row.id, row]));
  const ordered = ids.map(id => byId.get(id)).filter(Boolean);
  const peers = new Set(ordered);
  let i = 0;
  rows.forEach((row, slot) => { if (peers.has(row)) rows[slot] = ordered[i++]; });
}

export async function saveProjectOrder(lift, ids, request, snapshots) {
  const { gateway, projectId } = lift.group.dataset;
  const order = projectOrderPayload(ids, lift.kind === 'project-chats' ? projectId : null, gateway, parseTargetNamespacedId);
  await request(gateway)('/api/projects/reorder', { method: 'POST', body: JSON.stringify(order) });
  applyProjectOrder(snapshots.get(gateway), order);
}

export async function saveSessionOrder(ids) {
  // POST only the dragged section's ids. Pinned rows live in their own pinnedOnly section,
  // and the server treats every posted id as moved, so untouched pins must not ride along.
  const groups = new Map();
  ids.forEach((id) => {
    const parsed = parseTargetNamespacedId(id);
    const key = parsed ? parsed.gatewayId : '';
    if (!groups.has(key)) groups.set(key, []);
    const list = groups.get(key);
    const targetId = parsed?.targetId || id;
    if (!list.includes(targetId)) list.push(targetId);
  });
  for (const [gatewayId, sessionIds] of groups.entries()) {
    const options = { method: 'POST', body: JSON.stringify({ sessionIds, channel: 'mobile', state: 'all' }) };
    if (!gatewayId) await mobileGatewayFetch('/api/sessions/reorder', options);
    else {
      const target = getGateway(gatewayId);
      if (target?.execution?.enabled === true) await gatewayFetchJson(target, '/api/sessions/reorder', options);
    }
  }
}
