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
  /** Operation id holding this grant (one execution at a time). Cleared only by a release. */
  reservedBy?: string;
  reservedAt?: number;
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
 * no action means click. click_and_download is its own operation: a click
 * grant never authorizes a download click, or the reverse.
 */
function canonicalOperation(value: unknown, args?: any): string {
  const name = normalizeToolName(value).toLowerCase();
  const verb = (raw: string) => (raw === 'press_key' ? 'key' : raw === 'fill' ? 'type' : raw === 'download' ? 'click_and_download' : raw || 'click');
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

/** Canonical operation for a tool call (exported for request-time checks and tests). */
export function finalActionOperation(toolName: unknown, args?: any): string {
  return canonicalOperation(toolName, args);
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

// Keys that never name a target: binding only these is binding nothing.
const NON_TARGET_KEYS = new Set([
  'action', 'final_action_approval_id', 'finalActionApprovalId', 'observe', 'capture_after', 'fast',
  'dialog', 'dialog_text', 'timeout_ms', 'filename_hint', 'output_dir', 'steps', 'verify', 'hold_ms', 'tab_id',
]);

const DRAG_ENDPOINT_KEYS = ['from_ref', 'from_x', 'from_y', 'to_ref', 'to_x', 'to_y'] as const;

/**
 * A browser_drag grant must name both ends (from_ref or from_x+from_y, and
 * to_ref or to_x+to_y), and the call must use exactly those ends; otherwise a
 * grant for one drop could authorize another. '' = the grant binds this drag.
 */
export function dragGrantEndpointError(grantArgs: Record<string, any> | undefined, actualArgs: Record<string, any> | undefined): string {
  const value = (obj: Record<string, any> | undefined, key: string): string => {
    const raw = obj && typeof obj === 'object' ? obj[key] : undefined;
    if (raw == null || raw === '') return '';
    return typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : `invalid:${JSON.stringify(raw)}`;
  };
  const bindsEnd = (end: 'from' | 'to') => !!value(grantArgs, `${end}_ref`) || (!!value(grantArgs, `${end}_x`) && !!value(grantArgs, `${end}_y`));
  if (!bindsEnd('from') || !bindsEnd('to')) {
    return 'Final-action approval for browser_drag must bind both ends of the drag. Nothing was sent. Request a new approval with next_tool_args naming from_ref and to_ref (or from_x/from_y and to_x/to_y).';
  }
  for (const key of DRAG_ENDPOINT_KEYS) {
    if (value(grantArgs, key) !== value(actualArgs, key)) {
      return `Final-action approval does not match this drag (${key} differs from the approved drag). Nothing was sent.`;
    }
  }
  return '';
}

/**
 * Why a grant scope cannot authorize anything ('' = it binds a target). An
 * empty or legacy scope (no next_tool_name, or next_tool_args naming no
 * target) never matches a protected operation: it is the "approve whatever
 * comes next" grant the gate must not honour.
 */
export function finalActionScopeError(nextToolName: unknown, nextToolArgs: Record<string, any> | undefined): string {
  if (!normalizeToolName(nextToolName)) return 'This approval does not name the tool it is for (next_tool_name).';
  const args = nextToolArgs && typeof nextToolArgs === 'object' ? nextToolArgs : {};
  const targetKeys = Object.keys(args).filter((key) => !NON_TARGET_KEYS.has(key) && args[key] != null && args[key] !== '');
  if (!targetKeys.length) return 'This approval does not name its target (next_tool_args is empty).';
  return '';
}

function expectedArgsMatch(expected: Record<string, any> | undefined, actual: Record<string, any> | undefined): boolean {
  if (!expected || typeof expected !== 'object' || !Object.keys(expected).length) return false;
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

type GrantCheckInput = { sessionId: string; approvalId?: string; toolName: string; toolArgs?: Record<string, any> };
export type FinalActionGrantCheck = { ok: true; grant: FinalActionGrant } | { ok: false; message: string; code: 'missing' | 'session' | 'used' | 'in_use' | 'expired' | 'operation' | 'scope' | 'mismatch' };

/**
 * Read-only validation of a grant against one tool call: session, one-shot
 * state, reservation, expiry, operation, a scope that names a target, and the
 * bound arguments. Nothing is reserved or spent; callers evaluate the live
 * target BEFORE they reserve (a mismatch spends nothing).
 */
export function checkFinalActionApproval(input: GrantCheckInput, opId = ''): FinalActionGrantCheck {
  const approvalId = String(input.approvalId || '').trim();
  if (!approvalId) return { ok: false, code: 'missing', message: 'final_action_approval_id is required for this final action.' };
  const grant = grants.get(approvalId);
  if (!grant) return { ok: false, code: 'missing', message: `No approved final-action grant found for ${approvalId}. Request approval first.` };
  if (grant.sessionId !== input.sessionId) return { ok: false, code: 'session', message: 'Final-action approval belongs to a different session.' };
  if (grant.consumedAt) return { ok: false, code: 'used', message: 'Final-action approval was already used.' };
  if (grant.reservedBy && grant.reservedBy !== opId) {
    return { ok: false, code: 'in_use', message: 'Final-action approval is in use by another action that has not finished.' };
  }
  if (grant.expiresAt && Date.now() > grant.expiresAt) {
    if (!grant.reservedBy) grants.delete(approvalId);
    return { ok: false, code: 'expired', message: 'Final-action approval expired. Request approval again.' };
  }
  const scopeError = finalActionScopeError(grant.nextToolName, grant.nextToolArgs);
  if (scopeError) return { ok: false, code: 'scope', message: `${scopeError} It cannot authorize a final action; request a new approval that binds the exact target.` };
  if (canonicalOperation(grant.nextToolName, grant.nextToolArgs) !== canonicalOperation(input.toolName, input.toolArgs)) {
    return { ok: false, code: 'operation', message: `Final-action approval is for ${grant.nextToolName}, not ${input.toolName}.` };
  }
  if (canonicalOperation(input.toolName, input.toolArgs) === 'browser:drag') {
    const endpointError = dragGrantEndpointError(grant.nextToolArgs, input.toolArgs);
    if (endpointError) return { ok: false, code: 'mismatch', message: endpointError };
  }
  if (!expectedArgsMatch(grant.nextToolArgs, input.toolArgs)) {
    return { ok: false, code: 'mismatch', message: 'Final-action approval does not match this tool call.' };
  }
  return { ok: true, grant };
}

/**
 * Reserve a grant for exactly one operation id. Synchronous, so of two
 * concurrent uses exactly one wins; the other sees "in use". Only the holder
 * may then burn it (input was or may have been sent) or release it (a
 * definitive refusal before any press, reported once the execution is terminal).
 */
export function reserveFinalActionApproval(input: GrantCheckInput & { opId: string }): FinalActionGrantCheck {
  const opId = String(input.opId || '').trim();
  if (!opId) return { ok: false, code: 'missing', message: 'A final-action approval can only be used by a runtime operation.' };
  const checked = checkFinalActionApproval(input, '');
  if (!checked.ok) return checked;
  checked.grant.reservedBy = opId;
  checked.grant.reservedAt = Date.now();
  return checked;
}

/** Definitive pre-press refusal, execution terminal: the grant becomes usable again. */
export function releaseFinalActionReservation(approvalId: string, opId: string): boolean {
  const grant = grants.get(String(approvalId || '').trim());
  if (!grant || grant.consumedAt || !opId || grant.reservedBy !== opId) return false;
  grant.reservedBy = undefined;
  grant.reservedAt = undefined;
  return true;
}

/** Input dispatched, reply lost, or an ambiguous end: the grant is spent for good. */
export function burnFinalActionReservation(approvalId: string, opId: string): boolean {
  const grant = grants.get(String(approvalId || '').trim());
  if (!grant || !opId || grant.reservedBy !== opId) return false;
  if (!grant.consumedAt) grant.consumedAt = Date.now();
  return true;
}

/** available | reserved | used | missing (diagnostics and regressions; no labels or args). */
export function finalActionGrantState(approvalId: string): 'available' | 'reserved' | 'used' | 'missing' {
  const grant = grants.get(String(approvalId || '').trim());
  if (!grant) return 'missing';
  if (grant.consumedAt) return 'used';
  return grant.reservedBy ? 'reserved' : 'available';
}

/**
 * Validate and spend in one step, for executors with no separate dispatch
 * phase (desktop input, the Playwright lane). Same checks as a reservation.
 */
export function consumeFinalActionApproval(input: GrantCheckInput): { ok: true; grant: FinalActionGrant } | { ok: false; message: string } {
  const opId = `consume_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const reserved = reserveFinalActionApproval({ ...input, opId });
  if (!reserved.ok) return { ok: false, message: reserved.message };
  burnFinalActionReservation(reserved.grant.approvalId, opId);
  return { ok: true, grant: reserved.grant };
}
