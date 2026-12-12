import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from '../../config/config';
import { getLoadedSession, getSession, getSessionSummaryById, type Session } from '../session';
import { getSessionChannelHint } from './broadcaster';

// Before background index repair (or for an unindexed file), scan only for a
// possible match. Keep one result per path; a changed transcript is rechecked.
const legacyChecks = new Map<string, { size: number; mtimeMs: number; possible: boolean }>();
function legacyMayBeTelegram(file: string): boolean {
  const { size, mtimeMs } = fs.statSync(file);
  const cached = legacyChecks.get(file);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.possible;
  const possible = /"channel"\s*:\s*"telegram"/i.test(fs.readFileSync(file, 'utf8'));
  legacyChecks.set(file, { size, mtimeMs, possible });
  return possible;
}

/** Unlinked inbound messages need one ID, not a resume menu or a hydrated chat archive.
 * Enumerate names so native Telegram files survive a missing/stale sidebar index.
 * Hints and summaries only shortlist: always recheck visibility on the actual chat.
 */
export function latestTelegramResumeId(userId: number, eligible: (session: Session) => boolean): string | undefined {
  let files: string[];
  const dir = path.join(getConfig().getConfigDir(), 'sessions');
  try { files = fs.readdirSync(dir); }
  catch { return undefined; }
  let best: string | undefined;
  let newest = -Infinity;
  for (const file of files) {
    if (!file.endsWith('.json') || file === '_index.json') continue;
    const id = file.slice(0, -5);
    const namedOwner = /^telegram_(\d+)(?:_|$)/.exec(id);
    if (namedOwner && Number(namedOwner[1]) !== userId) continue;
    try {
      const loaded = getLoadedSession(id);
      if (!loaded && !id.startsWith('telegram_') && getSessionChannelHint(id)?.channel !== 'telegram') {
        const summary = getSessionSummaryById(id);
        if (summary?.resumeChannel !== 'telegram' && summary?.channel !== 'telegram' && summary?.lastOrigin?.channel !== 'telegram'
          && !(summary?.resumeChannel === undefined && legacyMayBeTelegram(path.join(dir, file)))) continue;
      }
      const session = loaded ?? getSession(id);
      if (!eligible(session)) continue;
      const time = Number(session.lastActiveAt || session.createdAt || Date.now());
      if (time > newest) { newest = time; best = session.id; }
    } catch { /* Skip unreadable candidates just like the explicit picker. */ }
  }
  return best;
}
