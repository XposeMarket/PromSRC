/**
 * Sidebar position. Every chat gets a rank at creation and a drag rewrites it,
 * so ranking by it alone froze lists (pinned chats never rose on new messages).
 * A rank now holds only until the chat has newer activity, then recency wins.
 * Ranks use a ms*1000 clock, so activity is scaled the same way. Desktop
 * (getSessionSortTime) and mobile (_drawerSessionRank) mirror this.
 */
export function sessionSidebarRank(summary: { sidebarOrder?: number; lastMessageAt?: number; lastActiveAt?: number; createdAt?: number }): number {
  const raw = Number(summary?.sidebarOrder);
  const order = summary?.sidebarOrder == null || !Number.isFinite(raw) ? undefined : Math.trunc(raw);
  const activity = Number(summary?.lastMessageAt || summary?.lastActiveAt || summary?.createdAt || 0) || 0;
  return order === undefined ? activity * 1000 : Math.max(order, activity * 1000);
}

function storedOrder(input: unknown): number | undefined {
  if (input == null || input === '') return undefined;
  const value = Number(input);
  if (!Number.isFinite(value)) return undefined;
  return Math.max(Number.MIN_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)));
}

/**
 * A drag rewrites only the index row; the transcript keeps its older order until
 * the next save. Hydrating from the transcript first let a cache-cold settle or
 * unsettle write that stale order back over the drag, so a valid index rank wins.
 */
export function pickStoredSidebarOrder(indexed: unknown, transcript: unknown): number | undefined {
  return storedOrder(indexed) ?? storedOrder(transcript);
}

/** Unmoved rows this close above the moved rows still yield to a drag (same-tick ties, Date.now()+index). */
export const SIDEBAR_REORDER_TIE_MS = 1000;

/**
 * Base rank for a drag. Future activity is honoured only from the moved rows: an
 * unmoved row ahead of the clock (even by a minute) used to lift every dragged row
 * above it, freezing them over later genuine messages. Unmoved rows count only
 * when within SIDEBAR_REORDER_TIE_MS of max(now, moved ranks).
 */
export function sidebarReorderBase(
  available: Array<Parameters<typeof sessionSidebarRank>[0] & { id: string }>,
  movedIds: string[],
  nowMs: number,
): number {
  const moved = new Set(movedIds);
  const nowRank = nowMs * 1000;
  const reference = available.reduce((max, row) => (moved.has(row.id) ? Math.max(max, sessionSidebarRank(row)) : max), nowRank);
  const ceiling = reference + SIDEBAR_REORDER_TIE_MS * 1000;
  const top = available.reduce((max, row) => {
    const rank = sessionSidebarRank(row);
    return rank <= ceiling ? Math.max(max, rank) : max;
  }, 0);
  return Math.max(nowRank, top + available.length + 1);
}
