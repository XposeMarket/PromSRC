import { normalizeContentReview, type ContentReview } from './content-review.js';

export type FinalActionKind =
  | 'post'
  | 'send'
  | 'publish'
  | 'submit'
  | 'purchase'
  | 'delete'
  | 'transfer'
  | 'other';

export interface FinalActionApprovalRequest {
  actionKind: FinalActionKind;
  targetLabel: string;
  summary: string;
  surface?: string;
  nextToolName?: string;
  nextToolArgs?: Record<string, any>;
  contentReview?: ContentReview;
  screenshotId?: string;
  /** Use window after the user approves. The window starts at grant time, not request time. */
  ttlMs?: number;
  /** Grant expiry, set at approval time. Unset while pending; pending cards are bounded separately by the approval-queue stale sweep (verification-flow.ts, createdAt-based). */
  expiresAt?: number;
}
interface FinalActionGrant extends FinalActionApprovalRequest {
  approvalId: string;
  sessionId: string;
  grantedAt: number;
  consumedAt?: number;
  grantedBy?: string;
}

const grants = new Map<string, FinalActionGrant>();
const DEFAULT_TTL_MS = 10 * 60 * 1000;

function normalizeToolName(value: unknown): string {
  return String(value || '').trim();
}

/**
 * Models see wrapper names (browser_act, desktop_window, desktop_input) and the
 * schema enum offers browser_click/desktop_click, while the gate checks the
 * internal action (browser_vision_click, desktop_window_click). Both sides map
 * to one exact operation (surface + click/key/type/...), so a click grant can
 * never be spent on a key press or on the other surface. A wrapper name with
 * no action means click. Target binding stays with next_tool_args, the
 * one-shot consume and the TTL.
 */
function canonicalOperation(value: unknown, args?: any): string {
  const name = normalizeToolName(value).toLowerCase();
  const verb = (raw: string) => (raw === 'press_key' ? 'key' : raw === 'fill' ? 'type' : raw === 'click_and_download' ? 'click' : raw || 'click');
  const action = String((args && typeof args === 'object' ? args.action : '') || '').trim().toLowerCase();
  // Target semantics stay distinct: DOM ref vs vision coordinates, and a
  // window-scoped desktop action vs a global one (which hits whatever window
  // has focus).
  if (name === 'browser_act') return `browser:${verb(action)}`;
  if (name === 'desktop_window') return `desktop-window:${verb(action)}`;
  if (name === 'desktop_input') return `desktop:${verb(action)}`;
  let match = /^browser_(vision_click|vision_type|click|press_key|key|type|fill|drag|upload_file|click_and_download)$/.exec(name);
  if (match) return `browser:${verb(match[1])}`;
  match = /^(?:voice_)?desktop_window_(click|press_key|key|type|drag|scroll)$/.exec(name);
  if (match) return `desktop-window:${verb(match[1])}`;
  match = /^(?:voice_)?desktop_(click|press_key|key|type|drag|scroll|click_text)$/.exec(name);
  if (match) return `desktop:${verb(match[1])}`;
  return name;
}

function normalizeComparableValue(value: any): any {
  if (Array.isArray(value)) return value.map(normalizeComparableValue);
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const key of Object.keys(value).sort()) {
      if (key === 'final_action_approval_id') continue;
      out[key] = normalizeComparableValue(value[key]);
    }
    return out;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return Number(value);
  return value;
}

function expectedArgsMatch(expected: Record<string, any> | undefined, actual: Record<string, any> | undefined): boolean {
  if (!expected || typeof expected !== 'object' || !Object.keys(expected).length) return true;
  const actualObj = actual && typeof actual === 'object' ? actual : {};
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (key === 'final_action_approval_id') continue;
    // Wrapper `action` is consumed by the wrapper; canonicalOperation already compared it.
    if (key === 'action' && !(key in actualObj)) continue;
    const left = normalizeComparableValue(expectedValue);
    const right = normalizeComparableValue((actualObj as any)[key]);
    if (JSON.stringify(left) !== JSON.stringify(right)) return false;
  }
  return true;
}

export function createFinalActionApprovalScope(input: {
  actionKind?: string;
  targetLabel?: string;
  summary?: string;
  surface?: string;
  nextToolName?: string;
  nextToolArgs?: Record<string, any>;
  contentReview?: ContentReview;
  screenshotId?: string;
  ttlMs?: number;
}): FinalActionApprovalRequest {
  const rawKind = String(input.actionKind || 'other').toLowerCase();
  const actionKind = (['post', 'send', 'publish', 'submit', 'purchase', 'delete', 'transfer', 'other'].includes(rawKind)
    ? rawKind
    : 'other') as FinalActionKind;
  const ttlMs = Math.max(30_000, Math.min(60 * 60 * 1000, Number(input.ttlMs || DEFAULT_TTL_MS)));
  return {
    actionKind,
    contentReview: normalizeContentReview(input.contentReview),
    targetLabel: String(input.targetLabel || '').trim().slice(0, 160) || actionKind,
    summary: String(input.summary || '').trim().slice(0, 1200) || `Approve final ${actionKind} action.`,
    surface: String(input.surface || '').trim().slice(0, 220) || undefined,
    nextToolName: normalizeToolName(input.nextToolName) || undefined,
    nextToolArgs: input.nextToolArgs && typeof input.nextToolArgs === 'object' ? input.nextToolArgs : undefined,
    screenshotId: String(input.screenshotId || '').trim() || undefined,
    // Do not stamp expiresAt here. A human may answer the card long after the agent
    // asked (phone, away from desk), and a request-time clock made approvals that
    // arrived after 10 min unusable. grantFinalActionApproval starts the clock.
    ttlMs,
  };
}

export function grantFinalActionApproval(sessionId: string, approvalId: string, scope: FinalActionApprovalRequest, grantedBy = 'approval'): FinalActionGrant {
  const grantedAt = Date.now();
  const ttlMs = Number(scope.ttlMs);
  const grant: FinalActionGrant = {
    ...scope,
    approvalId,
    sessionId,
    grantedAt,
    grantedBy,
    // Use window starts when the user approves. Scopes without ttlMs keep an explicit expiresAt.
    expiresAt: Number.isFinite(ttlMs) && ttlMs > 0 ? grantedAt + ttlMs : scope.expiresAt,
  };
  grants.set(approvalId, grant);
  return grant;
}

export function consumeFinalActionApproval(input: {
  sessionId: string;
  approvalId?: string;
  toolName: string;
  toolArgs?: Record<string, any>;
}): { ok: true; grant: FinalActionGrant } | { ok: false; message: string } {
  const approvalId = String(input.approvalId || '').trim();
  if (!approvalId) return { ok: false, message: 'final_action_approval_id is required for this final action.' };
  const grant = grants.get(approvalId);
  if (!grant) return { ok: false, message: `No approved final-action grant found for ${approvalId}. Request approval first.` };
  if (grant.sessionId !== input.sessionId) return { ok: false, message: 'Final-action approval belongs to a different session.' };
  if (grant.consumedAt) return { ok: false, message: 'Final-action approval was already used.' };
  if (grant.expiresAt && Date.now() > grant.expiresAt) {
    grants.delete(approvalId);
    return { ok: false, message: 'Final-action approval expired. Request approval again.' };
  }
  if (grant.nextToolName && canonicalOperation(grant.nextToolName, grant.nextToolArgs) !== canonicalOperation(input.toolName, input.toolArgs)) {
    return { ok: false, message: `Final-action approval is for ${grant.nextToolName}, not ${input.toolName}.` };
  }
  if (!expectedArgsMatch(grant.nextToolArgs, input.toolArgs)) {
    return { ok: false, message: 'Final-action approval does not match this tool call.' };
  }
  grant.consumedAt = Date.now();
  return { ok: true, grant };
}
