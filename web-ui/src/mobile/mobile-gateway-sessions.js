// Chat lists of every chosen computer for the drawer. Separate from the catalog,
// which every chat loads before it can show anything.
import {
  filterGatewayEntries, filterOnlineGatewayEntries, gatewayFetchJson, isMobileGatewayCatalogEnabled, loadGatewayCatalog,
  probeGateway, refreshGatewayStatuses, rememberComputers, targetNamespacedId,
} from './mobile-gateway-catalog.js';

const _limitToComputers = (params, entry) => { if (entry.computers) params.set('computer', entry.computers.join(',')); return params; };
/** An older gateway answers with every chat. That is no answer for one computer. */
const _checkLimited = (result, entry) => {
  if (entry.computers && result?.computer !== entry.computers.join(',')) throw new Error(`Update Prometheus on "${entry.name}" to see chats by computer.`);
  return result;
};

async function _loadOnlineSelectedGatewayEntries() {
  const selected = filterGatewayEntries(loadGatewayCatalog());
  if (!selected.length) return [];
  await refreshGatewayStatuses({ gatewayIds: selected.map((entry) => entry.gatewayId) });
  return filterOnlineGatewayEntries(filterGatewayEntries(loadGatewayCatalog()));
}

async function _loadGatewayActiveSessionIds(entry) {
  try {
    const status = await gatewayFetchJson(entry, '/api/mobile/chat/runs?view=ids');
    return {
      known: Array.isArray(status?.activeSessionIds),
      ids: new Set(
        (Array.isArray(status?.activeSessionIds) ? status.activeSessionIds : [])
          .map((id) => String(id || '').trim())
          .filter(Boolean),
      ),
    };
  } catch {
    return { known: false, ids: new Set() };
  }
}

const _askedAt = new Map();
/** A gateway that is not chosen may still keep chats of a computer that is. Its answer redraws the list when it changes anything. */
function _askOthersForComputers(chosen) {
  for (const entry of loadGatewayCatalog()) {
    if (chosen.some((item) => item.gatewayId === entry.gatewayId) || Date.now() - (_askedAt.get(entry.gatewayId) || 0) < 60_000) continue;
    _askedAt.set(entry.gatewayId, Date.now());
    probeGateway(entry)
      // It may answer under a new id, which is the one the catalog has from then on.
      .then(async (live) => rememberComputers(live.gatewayId, (await gatewayFetchJson(live, '/api/mobile/gateway/catalog?state=active&limit=1&offset=0'))?.computers))
      .catch(() => _askedAt.delete(entry.gatewayId));
  }
}

export async function loadMobileGatewaySessionPage({ limit = 20, offset = 0, offsets, state = 'active', onGatewayPage, onVerified } = {}) {
  const selected = filterGatewayEntries();
  if (!offsets && !offset) _askOthersForComputers(selected);
  const readPage = async (entry) => {
    // A newly online computer starts at zero, even on a later aggregate page.
    // null means exhausted: keep its existing rows and refresh run status only.
    const cursor = offsets ? (offsets.has(entry.gatewayId) ? offsets.get(entry.gatewayId) : 0) : offset;
    const activeSessionIdsPromise = _loadGatewayActiveSessionIds(entry);
    if (cursor === null) {
      const runs = await activeSessionIdsPromise;
      return { gateway: entry, sessions: [], activeSessionIds: runs.known ? runs.ids : null, nextOffset: null };
    }
    try {
      const params = _limitToComputers(new URLSearchParams({ state, limit: String(limit), offset: String(cursor) }), entry);
      let result;
      try {
        result = _checkLimited(await gatewayFetchJson(entry, `/api/mobile/gateway/catalog?${params.toString()}`), entry);
      } catch (catalogError) {
        const legacyParams = _limitToComputers(new URLSearchParams({ scope: 'all', includeAutomated: '1', state, limit: String(limit), offset: String(cursor) }), entry);
        result = _checkLimited(await gatewayFetchJson(entry, `/api/sessions?${legacyParams.toString()}`), entry);
      }
      rememberComputers(entry.gatewayId, result?.computers);
      const activeRunStatus = await activeSessionIdsPromise;
      const sessions = Array.isArray(result) ? result : result?.sessions;
      if (!Array.isArray(sessions)) throw new Error('Invalid session page');
      const next = cursor + sessions.length;
      const more = result.hasMore ?? (Number.isFinite(result.total) ? next < result.total : sessions.length >= limit);
      return {
        gateway: entry, offset: cursor, total: result.total ?? next,
        nextOffset: sessions.length && more ? next : null,
        activeSessionIds: activeRunStatus.known ? activeRunStatus.ids : null,
        sessions: sessions.map((session) => ({
          ...session,
          targetSessionId: String(session.id || '').trim(),
          gatewayId: entry.gatewayId,
          gatewayName: entry.name,
          id: targetNamespacedId(entry.gatewayId, session.id),
          activeRun: session.activeRun === true || activeRunStatus.ids.has(String(session.id || '').trim()),
          activeRunKnown: activeRunStatus.known,
        })),
      };
    } catch (error) {
      return { gateway: entry, sessions: [], nextOffset: cursor, error: String(error?.message || error || 'Gateway unavailable') };
    }
  };
  // Each computer must prove liveness, but a sleeping peer must not hold up
  // a healthy computer's first page. Recheck membership after async reads.
  const current = entry => filterOnlineGatewayEntries(filterGatewayEntries()).find(g => g.gatewayId === entry.gatewayId && g.origin === entry.origin && String(g.computers) === String(entry.computers));
  const results = await Promise.all(selected.map(async entry => {
    const verified = await probeGateway(entry).catch(() => null);
    if (!verified || verified.gatewayId !== entry.gatewayId || !current(entry)) return null;
    if (!offsets && !offset) onVerified?.(entry);
    const page = await readPage({ ...verified, computers: entry.computers });
    if (!current(entry)) return null;
    if (selected.length > 1 && !offsets && !offset && !page.error) onGatewayPage?.(page);
    return page;
  }));
  const pages = results.filter(page => page && current(page.gateway));
  const sessions = pages.flatMap((page) => page.sessions || []).sort((a, b) => Number(b.lastMessageAt || b.lastActiveAt || 0) - Number(a.lastMessageAt || a.lastActiveAt || 0));
  return {
    scope: 'all-gateways', sessions, offset, gateways: pages,
    offsets: new Map(pages.map(page => [page.gateway.gatewayId, page.nextOffset])),
    hasMore: pages.some(page => page.nextOffset !== null),
    total: pages.reduce((sum, page) => sum + (page.total || 0), 0),
  };
}
loadMobileGatewaySessionGroups.loadPage = loadMobileGatewaySessionPage;

export async function loadMobileGatewaySessionGroups(options = {}) {
  if (!isMobileGatewayCatalogEnabled()) return null;
  const page = await loadMobileGatewaySessionPage(options);
  return { sessions: page.sessions, mobile: page.sessions, mobilePage: page, channels: [], pageSize: options.limit || 20, state: options.state || 'active', activeChannel: 'all' };
}

export async function loadMobileGatewayPinnedSessions({ state = 'active', verifiedGatewayId } = {}) {
  const safeState = ['active', 'settled', 'all'].includes(String(state)) ? String(state) : 'active';
  // Pinned chats cannot be inferred from the ordinary bounded session page.
  // A pinned thread may be much older than the newest chats, so ask each live
  // selected gateway to apply its durable pinned filter before pagination.
  const selected = verifiedGatewayId
    ? filterOnlineGatewayEntries(filterGatewayEntries()).filter(g => g.gatewayId === verifiedGatewayId)
    : await _loadOnlineSelectedGatewayEntries();
  const pages = await Promise.all(selected.map(async (entry) => {
    try {
      const params = _limitToComputers(new URLSearchParams({
        scope: 'all',
        includeAutomated: '1',
        state: safeState,
        limit: '200',
        offset: '0',
        pinned: '1',
      }), entry);
      const result = _checkLimited(await gatewayFetchJson(entry, `/api/sessions?${params.toString()}`), entry);
      const sessions = Array.isArray(result?.sessions) ? result.sessions : [];
      return sessions
        .filter((session) => Number(session?.pinnedAt || 0) > 0)
        .map((session) => ({
          ...session,
          targetSessionId: String(session.id || '').trim(),
          gatewayId: entry.gatewayId,
          gatewayName: entry.name,
          id: targetNamespacedId(entry.gatewayId, session.id),
        }));
    } catch (error) {
      console.warn('[mobile gateways] Failed to load pinned sessions', entry?.gatewayId, error);
      return [];
    }
  }));
  return pages.flat().sort((a, b) =>
    Number(b.pinnedAt || 0) - Number(a.pinnedAt || 0)
    || Number(b.lastMessageAt || b.lastActiveAt || 0) - Number(a.lastMessageAt || a.lastActiveAt || 0));
}

loadMobileGatewaySessionGroups.loadPinned = loadMobileGatewayPinnedSessions;

export async function searchMobileGatewaySessions(query, { limit = 100, mode = 'content', state = 'active' } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const selected = await _loadOnlineSelectedGatewayEntries();
  const results = await Promise.all(selected.map(async (entry) => {
    try {
      const params = _limitToComputers(new URLSearchParams({ q, limit: String(limit), mode: mode === 'title' ? 'title' : 'content', scope: 'all', includeAutomated: '1', state }), entry);
      const response = _checkLimited(await gatewayFetchJson(entry, `/api/sessions/search?${params.toString()}`), entry);
      return (Array.isArray(response?.sessions) ? response.sessions : []).map((session) => ({
        ...session,
        gatewayId: entry.gatewayId,
        gatewayName: entry.name,
        targetSessionId: String(session.id || '').trim(),
        id: targetNamespacedId(entry.gatewayId, session.id),
      }));
    } catch { return []; }
  }));
  return results.flat().slice(0, limit);
}
