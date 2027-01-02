import { targetNamespacedId } from './mobile-gateway-catalog.js';

// Join by raw id only within one gateway. The drawer and every action it opens
// use scoped ids, including children which weren't on the latest chat page.
// `limited`: only chats the page has, in the project's own order.
export function projectView(snapshot, page, gatewayId, pinned, limited = false) {
  const groups = new Map(snapshot.map(p => [String(p.id), { ...p, sessions: [] }]));
  const members = new Map();
  const live = new Map();
  for (const p of snapshot) {
    for (const row of p.sessions || []) {
      if (row?.id && !members.has(row.id)) members.set(row.id, { owner: String(p.id), row });
    }
  }
  for (const s of [...(pinned || []), ...page.sessions]) {
    if ((s.gatewayId || '') !== gatewayId) continue;
    const id = s.targetSessionId || s.id;
    live.set(id, s);
    if (!s.projectId || page.projectsResolved?.has(gatewayId)) continue;
    const owner = String(s.projectId);
    if (!groups.has(owner)) groups.set(owner, { id: owner, name: s.projectName || 'Project', sessions: [] });
    members.set(id, { owner, row: members.get(id)?.row || { id } });
  }
  const runs = page.projectRuns?.get(gatewayId);
  for (const [id, { owner, row }] of members) {
    const current = live.get(id);
    if (limited && !current) continue;
    const child = { ...row, ...current, id: targetNamespacedId(gatewayId, id) || id, targetSessionId: id, gatewayId };
    if (groups.get(owner).place) child.place = groups.get(owner).place;
    if (runs instanceof Set) {
      child.activeRunKnown = true;
      child.activeRun = runs.has(id) || current?.activeRun === true && page.sessions.includes(current);
    }
    groups.get(owner).sessions.push(child);
  }
  return [...groups.values()].filter(project => !limited || project.sessions.length).map(project => ({
    ...project, gatewayId, id: targetNamespacedId(gatewayId, project.id) || project.id,
  }));
}

// An expanded project moves as one unit, but only its header floats under the finger.
// Project blocks from other computers and external harnesses are never drop targets.
export function drawerProjectPeer(unit, sibling) {
  return sibling.matches('.pm-project-group[data-project-id]') &&
    sibling.dataset.gateway === unit.dataset.gateway &&
    sibling.classList.contains('is-pinned-project') === unit.classList.contains('is-pinned-project');
}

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
