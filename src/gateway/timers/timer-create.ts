/** Creating a timer reads the chat it belongs to. The store itself stays independent of sessions, which cancel timers through it. */
import crypto from 'crypto';
import { getMainChatGoal, getSessionExternalAgent } from '../session';
import { type MainChatTimer, loadStore, saveStore } from './timer-store';

export function createMainChatTimer(input: {
  sessionId: string;
  instruction: string;
  dueAt: Date;
  label?: string;
  fromGoalTurn?: boolean;
  origin?: Record<string, any>;
  delivery?: Record<string, any>;
}): MainChatTimer {
  const instruction = String(input.instruction || '').trim();
  const goal = getMainChatGoal(input.sessionId);
  const origin = input.fromGoalTurn === true && goal?.status === 'active' && !goal.userStoppedAt
    ? { ...input.origin, goalId: goal.id } : input.origin;
  const sessionId = String(input.sessionId || '').trim();
  if (!sessionId) throw new Error('sessionId is required');
  if (getSessionExternalAgent(sessionId)) {
    throw new Error("Timers don't apply here: this chat is run by a connected agent (Codex), not Prometheus.");
  }
  if (!instruction) throw new Error('instruction is required');
  if (!Number.isFinite(input.dueAt.getTime())) throw new Error('dueAt must be valid');

  const now = new Date().toISOString();
  const timer: MainChatTimer = {
    id: `timer_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    sessionId,
    label: String(input.label || instruction.slice(0, 60) || 'Timer').trim(),
    instruction,
    dueAt: input.dueAt.toISOString(),
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    origin: origin && typeof origin === 'object' ? origin : undefined,
    delivery: input.delivery && typeof input.delivery === 'object' ? input.delivery : undefined,
  };
  const store = loadStore();
  store.timers.push(timer);
  saveStore(store);
  return timer;
}
