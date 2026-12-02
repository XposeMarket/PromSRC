/**
 * Site permissions for the in-app browser, gateway side
 * (plans/inapp-browser-permissions/PLAN.md, challenge in DEBATE.md).
 *
 * The desktop app holds waiting permission requests (camera, location,
 * notifications, clipboard reading, ...) and never grants one without an
 * answer. Every desktop-app reply carries the calling session's waiting
 * requests; for each new one this module posts ONE question card in that
 * chat, so the user can answer from any surface, including the phone. Card
 * answers go to the desktop app's /permission-answer through a question-kind
 * resolver (works after a gateway restart and never starts a chat turn).
 * Cards whose request is no longer waiting (answered on the desktop bar, timed
 * out, tab closed, desktop app restarted) are cancelled: on the session's next
 * reply, and by a check every 15 s while any permission card is open.
 * Agents can list requests and answers but never answer.
 */
import { callInHouseBrowser, isInHouseBrowserAvailable, setInHousePermissionRequestListener } from './inhouse';
import {
  createPrometheusQuestionPayload,
  getPrometheusQuestionQueue,
  registerQuestionKindResolver,
  serializePrometheusQuestionForClient,
  type PrometheusQuestionRecord,
} from '../prometheus-questions';

export type SitePermissionDecision = 'allow' | 'allow-always' | 'block';
export type SitePermissionRequest = {
  id: string; sessionId: string; tabId: string; partition: string; origin: string;
  kinds: string[]; text: string; fromFrame?: string; onScreen?: boolean; canAlways?: boolean;
  createdAt: number; expiresAt: number;
};

export const SITE_PERMISSION_CARD_PREFIX = 'site_permission_';
// Set on the card record by this module only; agent input never carries it.
export const SITE_PERMISSION_KIND = 'site_permission';
const OPTION_ONCE = 'Allow this time';
const OPTION_BLOCK = 'Block';
const optionAlways = (host: string) => `Always allow on ${host}`;
const RECONCILE_MS = 15_000;

function hostOf(origin: string): string {
  try { return new URL(origin).host; } catch { return String(origin || 'this site'); }
}

/** The card option text -> the desktop app's decision. */
export function decisionFromCardAnswer(selected: string): SitePermissionDecision | null {
  const value = String(selected || '').trim();
  if (value === OPTION_ONCE) return 'allow';
  if (value === OPTION_BLOCK) return 'block';
  if (value.startsWith('Always allow on ')) return 'allow-always';
  return null;
}

/** Card text and options for one waiting request. */
export function sitePermissionCardQuestion(request: SitePermissionRequest): { id: string; label: string; mode: 'single_select'; options: string[]; allowOther: false } {
  const where = request.onScreen === false
    ? ' (a background tab in the in-app browser on your desktop)'
    : ' (the in-app browser on your desktop)';
  const options = request.canAlways === false
    ? [OPTION_ONCE, OPTION_BLOCK]
    : [OPTION_ONCE, optionAlways(hostOf(request.origin)), OPTION_BLOCK];
  return {
    id: `${SITE_PERMISSION_CARD_PREFIX}${request.id}`,
    label: `Site permission: ${request.text}${where}. Allow it?`,
    mode: 'single_select',
    options,
    allowOther: false,
  };
}

function originTypeFor(sessionId: string): PrometheusQuestionRecord['originType'] {
  if (/^task_/.test(sessionId)) return 'background_task';
  if (/^(background_|subagent_)/.test(sessionId)) return 'subagent';
  if (/^(schedule|cron|job)_/.test(sessionId)) return 'scheduled_task';
  return 'main_chat';
}

function broadcast(event: Record<string, any>): void {
  try {
    const { broadcastWS } = require('../comms/broadcaster') as typeof import('../comms/broadcaster');
    broadcastWS(event);
  } catch {}
}

const requestIdOf = (record: PrometheusQuestionRecord): string => {
  if (record.kind !== SITE_PERMISSION_KIND) return ''; // an agent card with a matching id is not a permission card
  const qid = String(record.questions?.[0]?.id || '');
  return qid.startsWith(SITE_PERMISSION_CARD_PREFIX) ? qid.slice(SITE_PERMISSION_CARD_PREFIX.length) : '';
};

/** Open permission cards (optionally for one session), keyed by request id. */
function openPermissionCards(sessionId = ''): Map<string, PrometheusQuestionRecord> {
  const out = new Map<string, PrometheusQuestionRecord>();
  for (const record of getPrometheusQuestionQueue().listPending()) {
    if (sessionId && record.sessionId !== sessionId) continue;
    const requestId = requestIdOf(record);
    if (requestId) out.set(requestId, record);
  }
  return out;
}

function cancelCard(card: PrometheusQuestionRecord): void {
  const cancelled = getPrometheusQuestionQueue().cancel(card.id, 'site-permission-settled');
  if (cancelled) broadcast({ type: 'question_cancelled', sessionId: cancelled.sessionId, taskId: cancelled.taskId, questionId: cancelled.id });
}

let reconcileTimer: NodeJS.Timeout | null = null;
/** Cancels open permission cards whose request is no longer waiting in the desktop app. */
export async function reconcileSitePermissionCards(): Promise<number> {
  const cards = openPermissionCards();
  if (!cards.size) return 0;
  const data = await listSitePermissions();
  if (!data) return 0; // app not reachable right now: keep cards, try again later
  const waiting = new Set(data.pending.map((r) => r.id));
  let cancelled = 0;
  for (const [requestId, card] of cards) if (!waiting.has(requestId)) { cancelCard(card); cancelled += 1; }
  return cancelled;
}
function scheduleReconcile(): void {
  if (reconcileTimer) return;
  reconcileTimer = setInterval(() => {
    reconcileSitePermissionCards()
      .catch(() => 0)
      .finally(() => {
        if (!openPermissionCards().size && reconcileTimer) { clearInterval(reconcileTimer); reconcileTimer = null; }
      });
  }, RECONCILE_MS);
  reconcileTimer.unref?.();
}

/**
 * Called with the session's CURRENT waiting requests (from a desktop-app
 * reply): new requests get a card, cards for requests no longer waiting are
 * cancelled.
 */
export function syncSitePermissionCards(sessionId: string, requests: unknown): void {
  const sid = String(sessionId || '').trim();
  if (!sid || !Array.isArray(requests)) return;
  const waiting = (requests as SitePermissionRequest[]).filter((r) => r && typeof r.id === 'string' && r.sessionId === sid && /^https?:\/\//.test(String(r.origin || '')));
  if (!waiting.length && !reconcileTimer) return; // no permission cards open anywhere
  const cards = openPermissionCards(sid);
  const queue = getPrometheusQuestionQueue();
  for (const request of waiting) {
    if (cards.has(request.id)) continue;
    let card: PrometheusQuestionRecord;
    try {
      card = queue.create({
        ...createPrometheusQuestionPayload({
          sessionId: sid,
          originType: originTypeFor(sid),
          originLabel: 'In-app browser',
          ttlMs: Math.max(60_000, Number(request.expiresAt || 0) - Date.now()),
          questions: [sitePermissionCardQuestion(request)],
        }),
        kind: SITE_PERMISSION_KIND,
      });
    } catch {
      continue;
    }
    broadcast({ type: 'question_created', sessionId: sid, questionId: card.id, summary: card.prompt, question: serializePrometheusQuestionForClient(card) });
    scheduleReconcile();
  }
  const live = new Set(waiting.map((r) => r.id));
  for (const [requestId, card] of cards) if (!live.has(requestId)) cancelCard(card);
}

/** The user's answer (desktop bar, Settings, or a card). Cancels that request's open card. */
export async function answerSitePermission(id: string, decision: SitePermissionDecision): Promise<any> {
  if (!['allow', 'allow-always', 'block'].includes(decision)) throw new Error('decision must be allow, allow-always or block.');
  const requestId = String(id || '');
  const settled: any = await callInHouseBrowser('permission-answer', { id: requestId, decision }, 8_000);
  const card = openPermissionCards().get(requestId);
  if (card) cancelCard(card);
  return settled;
}

/** Waiting requests and remembered answers, or null when the desktop app is not reachable. */
export async function listSitePermissions(): Promise<{ pending: SitePermissionRequest[]; remembered: any[] } | null> {
  if (!isInHouseBrowserAvailable()) return null;
  try {
    const result: any = await callInHouseBrowser('permissions', {}, 6_000);
    return { pending: Array.isArray(result?.pending) ? result.pending : [], remembered: Array.isArray(result?.remembered) ? result.remembered : [] };
  } catch {
    return null;
  }
}

/** Forget a remembered answer (one kind, or every kind for the site when kind is empty): the site is asked again. */
export async function forgetSitePermission(partition: string, origin: string, kind = ''): Promise<number> {
  const result: any = await callInHouseBrowser('permission-forget', { partition: String(partition || ''), origin: String(origin || ''), kind: String(kind || '') }, 6_000);
  return Number(result?.removed || 0);
}

/** browser_session(action:"site_permissions") for agents: read-only, and no request ids. */
export async function describeSitePermissionsForAgent(): Promise<{ result: string; error: boolean }> {
  const data = await listSitePermissions();
  if (!data) return { result: 'The in-app browser is not running, so there are no site permissions to show.', error: false };
  const lines = ['In-app browser site permissions. Only the user can answer or change these (a bar above the page, a card in the chat, or Settings > Browser).'];
  if (data.pending.length) {
    lines.push('Waiting for the user:');
    for (const r of data.pending) lines.push(`- ${r.text} (blocked after ${new Date(r.expiresAt).toLocaleTimeString()} without an answer)`);
  } else {
    lines.push('Nothing is waiting for an answer.');
  }
  if (data.remembered.length) {
    lines.push('Remembered answers:');
    for (const r of data.remembered) lines.push(`- ${hostOf(r.origin)}: ${r.decision === 'allow' ? 'allowed to' : 'blocked from'} ${r.label || r.kind}`);
  } else {
    lines.push('No remembered answers: every site asks.');
  }
  return { result: lines.join('\n'), error: false };
}

// A permission card's answer goes to the desktop app, from any gateway process.
registerQuestionKindResolver(SITE_PERMISSION_KIND, SITE_PERMISSION_CARD_PREFIX, (record) => {
  const requestId = requestIdOf(record);
  const question = record.questions?.[0];
  const answer = (record.answers || []).find((a: any) => a?.id === question?.id) || (record.answers || [])[0];
  const decision = decisionFromCardAnswer(String(answer?.selected?.[0] || ''));
  if (!requestId || !decision) return;
  answerSitePermission(requestId, decision).catch((err: any) => {
    console.warn(`[site-permissions] card answer for ${requestId} not applied: ${err?.message || err}`);
  });
});

// Every desktop-app reply that carries waiting requests updates the cards.
setInHousePermissionRequestListener((sessionId, requests) => {
  try { syncSitePermissionCards(sessionId, requests); } catch {}
});

// Cards saved before a restart: check them once the gateway has settled.
setTimeout(() => { if (openPermissionCards().size) scheduleReconcile(); }, 10_000).unref?.();
