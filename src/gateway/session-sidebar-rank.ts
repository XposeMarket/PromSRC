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
