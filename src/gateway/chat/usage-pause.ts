import { flushSession, getLoadedSession, getSession, sessionExists } from '../session';
import { createMainChatTimer } from '../timers/timer-create';
import { cancelMainChatTimer, listMainChatTimers, updateMainChatTimer, type MainChatTimer } from '../timers/timer-store';
import { captureChatTurnRouteSnapshot } from './chat-model-route';
import type { Request, Response } from 'express';
import { assertSafeStorageId } from '../storage/storage-paths';
import { readResumeWindows } from '../../providers/provider-usage-limits';

export interface UsagePause {
  id: string;
  provider: string;
  model: string;
  account?: string;
  reset?: number;
  left?: boolean;
}

function latest(sessionId: string) {
  if (!getLoadedSession(sessionId) && !sessionExists(sessionId)) return;
  const row = getSession(sessionId).history.at(-1);
  return row?.role === 'assistant' ? row.usagePause : undefined;
}

function sameRoute(sessionId: string, pause: UsagePause) {
  try {
    const { snapshot } = captureChatTurnRouteSnapshot(sessionId);
    return snapshot.providerId === pause.provider && snapshot.model === pause.model && snapshot.accountId === pause.account;
  } catch { return false; }
}

export async function usagePauseHttp(req: Request, res: Response) {
  const { sessionId, action, id, notice } = req.body || {};
  if (typeof sessionId !== 'string' || !sessionId || !['status', 'resume', 'leave', 'cancel'].includes(action)) {
    res.status(400).json({ error: 'Invalid pause request' }); return;
  }
  try {
    const pause = await usagePauseAction(assertSafeStorageId(sessionId, 'session id'), action, id, notice);
    res.json({ pause });
  } catch { res.status(409).json({ error: 'Could not update this pause. Refresh the chat and try again.' }); }
}

export async function usagePauseAction(sessionId: string, action: string, id?: string, notice?: string, read = readResumeWindows) {
  const pause = latest(sessionId);
  if (!pause || (action === 'status' ? getSession(sessionId).history.at(-1)?.content !== notice : pause.id !== id)) return null;
  const find = () => listMainChatTimers({ sessionId }).find(t => t.origin?.usagePause === pause.id && t.status !== 'failed');
  let timer = find();
  if (action === 'cancel' || action === 'leave') {
    if (timer?.status === 'running') throw new Error('Already running');
    if (timer) cancelMainChatTimer(timer.id);
    timer = undefined;
    if (action === 'leave') {
      pause.left = true;
      if (!flushSession(sessionId)) { delete pause.left; throw new Error('Cannot save'); }
    }
  }
  const supported = ['anthropic', 'openai_codex', 'xai'].includes(pause.provider);
  if (!pause.left && !timer && !Number.isFinite(pause.reset) && supported && action === 'status') {
    const windows = await read(pause).catch(() => []);
    if (latest(sessionId) !== pause) return null;
    const resets = windows.filter(w => w.used_percent >= 100).map(w => Date.parse(w.reset_at || ''));
    const reset = Math.max(...resets);
    if (Number.isFinite(reset) && reset > Date.now()) pause.reset = reset;
    timer = find();
  }
  const enabled = supported && Number.isFinite(pause.reset) && !pause.left && sameRoute(sessionId, pause);
  if (action === 'resume' && !timer) {
    if (!enabled || !flushSession(sessionId)) throw new Error('Cannot schedule');
    timer = createMainChatTimer({ sessionId, dueAt: new Date(pause.reset!), label: 'Resume when reset',
      instruction: 'Continue the interrupted request from its saved progress. Verify prior work before taking action. Do not repeat completed actions.',
      origin: { usagePause: pause.id } });
  }
  return { id: pause.id, provider: pause.provider, reset: pause.reset, enabled, left: pause.left, scheduled: !!timer, running: timer?.status === 'running' };
}

// Never steer a continuation into a different request. Recheck after the network
// read: the owner may have cancelled, changed routes or continued manually.
export async function readyToResume(timer: MainChatTimer, read = readResumeWindows) {
  const pause = latest(timer.sessionId);
  if (!pause || pause.left || pause.id !== timer.origin?.usagePause || !pause.reset || !sameRoute(timer.sessionId, pause)) {
    cancelMainChatTimer(timer.id);
    return false;
  }
  const windows = await read(pause, true).catch(() => []);
  if (latest(timer.sessionId) !== pause || pause.left || !sameRoute(timer.sessionId, pause)) {
    cancelMainChatTimer(timer.id);
    return false;
  }
  const now = Date.now();
  if (now >= pause.reset && windows.length && windows.every(w => Number.isFinite(w.used_percent) && w.used_percent >= 0 && w.used_percent < 100 && (!w.reset_at || Date.parse(w.reset_at) > now))) return true;
  if (now - pause.reset > 24 * 3600_000) cancelMainChatTimer(timer.id);
  else updateMainChatTimer(timer.id, { dueAt: new Date(Math.max(pause.reset, now + 300_000)).toISOString() });
  return false;
}
