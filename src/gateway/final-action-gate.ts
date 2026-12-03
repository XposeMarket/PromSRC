/**
 * final-action-gate.ts — server-owned, mandatory final-action enforcement for
 * browser/desktop UI automation.
 *
 * Before this module, browser/desktop click and key handlers only consumed a
 * final-action grant when the model *chose* to pass final_action_approval_id.
 * Omitting the id simply performed the click (audit 2026-10-14, B-H2). Now every
 * consequential interaction handler calls the gate:
 *
 *   1. The runtime classifies the *target* (snapshot label of the clicked ref,
 *      accessibility name, OCR query, SOM label) with the shared
 *      ui-action-policy taxonomy, BEFORE any grant is looked at. Hand-off kinds
 *      (captcha, password change, safety bypass) are refused even with a grant.
 *   2. A supplied approval id is validated read-only first (session, one-shot,
 *      expiry, operation, a scope that names the target). It is reserved or
 *      spent only when the target needs it and the call is about to run, so a
 *      refused or mismatched call spends nothing.
 *   3. Consequential kinds (send/post/purchase/delete/permissions/install/
 *      financial) fail closed until the user grants a one-shot approval.
 *
 * The classification input comes from runtime state (the last DOM snapshot,
 * resolved SOM element), never from model-written free text, so a model cannot
 * talk its way past the gate by describing a "Post" button as "Continue".
 *
 * Tool results use six outcomes (one line each): BLOCKED (manual only), NEEDS
 * APPROVAL, STALE (observe again), UNSUPPORTED FORM, done (the normal result),
 * and OUTCOME UNKNOWN. None of them suggests turning the gate off.
 *
 * Owner escape hatch: security.final_action_gate = "off" in config, or
 * PROMETHEUS_FINAL_ACTION_GATE=off. Lite permission mode does NOT disable it.
 */
import { evaluateUiActionRisk, type UiActionSurface } from './ui-action-policy';
import { randomUUID } from 'node:crypto';
import {
  burnFinalActionReservation,
  checkFinalActionApproval,
  consumeFinalActionApproval,
  dragGrantEndpointError,
  releaseFinalActionReservation,
  reserveFinalActionApproval,
} from './final-action-approvals.js';

export { dragGrantEndpointError };

export type FinalActionGateMode = 'enforce' | 'off';

/** Decision kinds the gate enforces. login/upload are pre-approvable and stay advisory. */
export const ENFORCED_FINAL_ACTION_KINDS: ReadonlySet<string> = new Set([
  'final_submit',
  'delete_data',
  'account_create_final',
  'financial_or_medical',
  'permissions_or_keys',
  'install_software',
  'password_change_final',
  'bypass_safety',
  'captcha',
]);

const VERB_GATED_KINDS: ReadonlySet<string> = new Set(['financial_or_medical', 'permissions_or_keys', 'install_software']);
const reActionVerb = /\b(send|post|publish|submit|purchase|buy|pay|order|checkout|transfer|confirm|apply|install|add|grant|allow|authori[sz]e|share|invite|create|generate|save|update|approve|accept|enable|file)\b/i;

export function resolveFinalActionGateMode(): FinalActionGateMode {
  const env = String(process.env.PROMETHEUS_FINAL_ACTION_GATE || '').trim().toLowerCase();
  if (env === 'off' || env === '0' || env === 'false') return 'off';
  try {
    // Lazy require keeps this module importable from lightweight regressions.
    const { getConfig } = require('../config/config');
    const value = String((getConfig().getConfig() as any)?.security?.final_action_gate || '').trim().toLowerCase();
    if (value === 'off') return 'off';
  } catch { /* config unavailable: stay enforcing */ }
  return 'enforce';
}

/** Join runtime-derived target descriptors into one bounded classification string. */
export function buildUiActionIntent(parts: unknown[]): string {
  return parts
    .map((part) => (part == null ? '' : String(part).trim()))
    .filter(Boolean)
    .join(' | ')
    .slice(0, 2000);
}

/** Extract only the SOM element description from a desktop sourceNote (never window titles). */
export function somLabelFromSourceNote(sourceNote: unknown): string {
  const match = String(sourceNote || '').match(/\[SOM #\d+ ([^\]]*?)\s*->/);
  return match ? match[1].trim() : '';
}

// --- outcomes ------------------------------------------------------------------

export type FinalActionOutcome = 'blocked' | 'needs_approval' | 'stale' | 'unsupported' | 'unknown';
const OUTCOME_PREFIX: Record<FinalActionOutcome, string> = {
  blocked: 'BLOCKED (manual only):',
  needs_approval: 'NEEDS APPROVAL:',
  stale: 'STALE (observe again):',
  unsupported: 'UNSUPPORTED FORM:',
  unknown: 'OUTCOME UNKNOWN:',
};

/** One actionable line for a non-done outcome. The done outcome is the tool's normal result. */
export function finalActionOutcomeLine(outcome: FinalActionOutcome, text: string): string {
  return `${OUTCOME_PREFIX[outcome]} ${String(text || '').replace(/\s+/g, ' ').trim()}`;
}

/** Display label for a target: bounded, single line, quotes kept. */
export function finalActionDisplayLabel(label: string): string {
  return String(label || 'that control').replace(/\s+/g, ' ').trim().slice(0, 120) || 'that control';
}

/** Manual handoff for a protected in-app click or drag (no grant is spent). */
export function finalActionManualHandoff(label: string, verb: 'Press' | 'Drag' = 'Press'): string {
  return finalActionOutcomeLine('blocked', `Prometheus stopped at ${finalActionDisplayLabel(label)}. ${verb === 'Drag' ? 'Drag it yourself' : 'Press it yourself'}, or wait for the next update. Nothing was sent.`);
}

// --- strict refs -----------------------------------------------------------------

export type StrictRef = { kind: 'absent' } | { kind: 'ref'; ref: number } | { kind: 'invalid'; raw: unknown };

/**
 * Snapshot refs are whole JSON numbers >= 1. Strings ("12", "@12", and an
 * explicitly supplied ""), fractions and zero are refused, never coerced,
 * floored or treated as "no ref". Only an omitted (undefined/null) ref is absent.
 */
export function parseStrictRef(raw: unknown): StrictRef {
  if (raw === undefined || raw === null) return { kind: 'absent' };
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return { kind: 'ref', ref: raw };
  return { kind: 'invalid', raw };
}

export function isStrictRef(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0;
}

export function strictRefRefusal(name: string, raw: unknown): string {
  let shown = '';
  try { shown = JSON.stringify(raw) ?? String(raw); } catch { shown = String(raw); }
  return finalActionOutcomeLine('unsupported', `${name} must be a whole number like 12 (got ${shown.slice(0, 40)}). Nothing was sent. Use a whole-number ref from the latest snapshot.`);
}

/** First invalid ref among named args, as a refusal line ('' = all absent or valid). */
export function strictRefArgsRefusal(args: Record<string, any> | undefined, names: string[]): string {
  for (const name of names) {
    const parsed = parseStrictRef(args?.[name]);
    if (parsed.kind === 'invalid') return strictRefRefusal(name, parsed.raw);
  }
  return '';
}

// --- classification ----------------------------------------------------------------

export type FinalActionTargetClass = {
  level: 'ordinary' | 'protected' | 'handoff';
  actionKind: string;
  reason: string;
};

/** Classify one runtime-derived target description. Pure. */
export function classifyFinalActionTarget(input: { surface: UiActionSurface; toolName: string; intent: string }): FinalActionTargetClass {
  const intent = String(input.intent || '').trim();
  if (!intent) return { level: 'ordinary', actionKind: 'unclassified', reason: '' };
  const decision = evaluateUiActionRisk({ surface: input.surface, toolName: input.toolName, intent, hasFinalActionApproval: false });
  if (decision.mode === 'allow' || !ENFORCED_FINAL_ACTION_KINDS.has(decision.actionKind)) {
    return { level: 'ordinary', actionKind: decision.actionKind, reason: decision.reason };
  }
  // Noun-only kinds ("Bank of America" link, "Access settings" tab) are
  // navigation unless the target also carries an action verb.
  if (VERB_GATED_KINDS.has(decision.actionKind) && !reActionVerb.test(intent)) {
    return { level: 'ordinary', actionKind: decision.actionKind, reason: decision.reason };
  }
  return { level: decision.mode === 'handoff' || decision.mode === 'deny' ? 'handoff' : 'protected', actionKind: decision.actionKind, reason: decision.reason };
}

// --- gates ----------------------------------------------------------------------------

export type FinalActionReservation = { approvalId: string; opId: string };

export type FinalActionGateResult =
  | { ok: true; approved: boolean; actionKind?: string; reservation?: FinalActionReservation; grantUnused?: boolean }
  | { ok: false; actionKind: string; message: string; handoff?: boolean };

function grantRefusal(message: string): Extract<FinalActionGateResult, { ok: false }> {
  return { ok: false, actionKind: 'final_action_grant', message: finalActionOutcomeLine('needs_approval', `${message} Nothing was sent.`) };
}

function handoffRefusal(cls: FinalActionTargetClass, target: string): Extract<FinalActionGateResult, { ok: false }> {
  return {
    ok: false,
    actionKind: cls.actionKind,
    handoff: true,
    message: finalActionOutcomeLine('blocked', `final-action gate (${cls.actionKind}) on target "${target.slice(0, 160)}": ${cls.reason} Hand this step to the user instead of automating it. Nothing was sent.`),
  };
}

function needsApproval(cls: FinalActionTargetClass, target: string, toolName: string): Extract<FinalActionGateResult, { ok: false }> {
  return {
    ok: false,
    actionKind: cls.actionKind,
    message: finalActionOutcomeLine('needs_approval', `final-action gate (${cls.actionKind}) on target "${target.slice(0, 160)}": ${cls.reason} Call request_final_action_approval with next_tool_name:"${toolName}" and next_tool_args naming this exact target, then retry this exact call with final_action_approval_id. Nothing was sent.`),
  };
}

/**
 * Generic gate (desktop input, browser keys, vision): classify first, then
 * validate and spend a supplied grant only when the target needs it or cannot
 * be classified (an empty intent). An ordinary target leaves the grant unspent.
 */
export function enforceFinalActionGate(input: {
  sessionId: string;
  toolName: string;
  args: Record<string, any>;
  surface: UiActionSurface;
  /** Runtime-derived target description. Empty = unclassifiable (allowed, see SECURITY.md). */
  intent: string;
  /** Tool name used for the taxonomy when the real name does not reveal the input kind. */
  classifyAs?: string;
  mode?: FinalActionGateMode;
}): FinalActionGateResult {
  const args = input.args || {};
  const approvalId = finalActionApprovalId(args);
  const mode = input.mode || resolveFinalActionGateMode();
  const intent = String(input.intent || '').trim();
  const cls = mode === 'off' ? { level: 'ordinary' as const, actionKind: 'gate_off', reason: '' }
    : classifyFinalActionTarget({ surface: input.surface, toolName: input.classifyAs || input.toolName, intent });
  if (cls.level === 'handoff') return handoffRefusal(cls, intent);
  if (approvalId) {
    const checked = checkFinalActionApproval({ sessionId: input.sessionId, approvalId, toolName: input.toolName, toolArgs: args });
    if (!checked.ok) return grantRefusal(checked.message);
    // A classified ordinary target does not need the grant: keep it for the real action.
    if (mode !== 'off' && intent && cls.level === 'ordinary') return { ok: true, approved: false, actionKind: cls.actionKind, grantUnused: true };
    const spent = consumeFinalActionApproval({ sessionId: input.sessionId, approvalId, toolName: input.toolName, toolArgs: args });
    if (!spent.ok) return grantRefusal(spent.message);
    return { ok: true, approved: true };
  }
  if (cls.level === 'ordinary') return { ok: true, approved: false, actionKind: cls.actionKind };
  return needsApproval(cls, intent, input.toolName);
}

/**
 * Gate for browser actions that target snapshot refs (browser_click ref,
 * browser_drag from_ref/to_ref, browser_click_and_download ref) on either
 * browser backend. Every ref's label comes from runtime snapshot state
 * (labelForRef reads the in-app rows actually returned to the caller, or the
 * Playwright snapshot). Each ref is classified on its own (with any model
 * descriptors), so one endpoint can never exempt another; the strictest wins.
 *
 * Order (nothing is spent before the last step):
 *   strict refs -> unresolved refs refuse (stale) -> classification ->
 *   hand-off refuses -> protected: in-app manual only (PR A ships no identity
 *   capability), drags manual only, Playwright needs a grant -> the grant is
 *   validated, then reserved for this operation id.
 */
export function enforceBrowserRefFinalActionGate(input: {
  sessionId: string;
  toolName: string;
  args: Record<string, any>;
  refs: unknown[];
  descriptors?: unknown[];
  labelForRef: (ref: number) => string;
  mode?: FinalActionGateMode;
  /** Which executor runs the action. Defaults to playwright (grants allowed). */
  backend?: 'inapp' | 'playwright';
  /** Operation id the grant is reserved for (required to use a grant). */
  opId?: string;
}): FinalActionGateResult {
  const mode = input.mode || resolveFinalActionGateMode();
  const args = input.args || {};
  const approvalId = finalActionApprovalId(args);
  const labels: string[] = [];
  const unresolved: number[] = [];
  for (const raw of input.refs || []) {
    const parsed = parseStrictRef(raw);
    if (parsed.kind === 'absent') continue;
    if (parsed.kind === 'invalid') return { ok: false, actionKind: 'invalid_ref', message: strictRefRefusal('ref', parsed.raw) };
    let label = '';
    try { label = String(input.labelForRef(parsed.ref) || '').trim(); } catch { label = ''; }
    if (label) labels.push(label);
    else unresolved.push(parsed.ref);
  }
  if (mode === 'off') {
    // Owner switch: no classification, but a supplied grant is still validated and spent.
    if (!approvalId) return { ok: true, approved: false };
    const spent = consumeFinalActionApproval({ sessionId: input.sessionId, approvalId, toolName: input.toolName, toolArgs: args });
    return spent.ok ? { ok: true, approved: true } : grantRefusal(spent.message);
  }
  if (unresolved.length) {
    const refsText = unresolved.map((ref) => `@${ref}`).join(', ');
    return {
      ok: false,
      actionKind: 'unresolved_target',
      message: finalActionOutcomeLine('stale', `${refsText} is not in the browser snapshot rows you were shown, so the runtime cannot tell whether this ${input.toolName} is a send/post/purchase. Nothing was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.`),
    };
  }
  const descriptors = input.descriptors || [];
  const intents = labels.length ? labels.map((label) => buildUiActionIntent([label, ...descriptors])) : [buildUiActionIntent(descriptors)];
  let worst: { cls: FinalActionTargetClass; intent: string; label: string } | null = null;
  const rank = { ordinary: 0, protected: 1, handoff: 2 } as const;
  intents.forEach((intent, i) => {
    const cls = classifyFinalActionTarget({ surface: 'browser', toolName: input.toolName, intent });
    if (!worst || rank[cls.level] > rank[worst.cls.level]) worst = { cls, intent, label: labels[i] || String(descriptors.find((d) => d != null && d !== '') || '') };
  });
  const top = worst as { cls: FinalActionTargetClass; intent: string; label: string } | null;
  if (top && top.cls.level === 'handoff') return handoffRefusal(top.cls, top.intent);
  if (top && top.cls.level === 'protected') {
    const isDrag = input.toolName === 'browser_drag';
    // Protected drags are manual everywhere (aborting a started drag is not safe).
    // Protected in-app clicks are manual until the desktop app ships the identity capability.
    if (isDrag || input.backend === 'inapp') {
      return { ok: false, actionKind: top.cls.actionKind, handoff: true, message: finalActionManualHandoff(top.label || top.intent, isDrag ? 'Drag' : 'Press') };
    }
    if (!approvalId) return needsApproval(top.cls, top.intent, input.toolName);
    const opId = String(input.opId || '').trim();
    const reserved = reserveFinalActionApproval({ sessionId: input.sessionId, approvalId, toolName: input.toolName, toolArgs: args, opId });
    if (!reserved.ok) return grantRefusal(reserved.message);
    return { ok: true, approved: true, actionKind: top.cls.actionKind, reservation: { approvalId, opId } };
  }
  if (approvalId) {
    // Ordinary target: the grant is not needed and stays unspent, but a bad id is still refused.
    const checked = checkFinalActionApproval({ sessionId: input.sessionId, approvalId, toolName: input.toolName, toolArgs: args });
    if (!checked.ok) return grantRefusal(checked.message);
    return { ok: true, approved: false, actionKind: top?.cls.actionKind, grantUnused: true };
  }
  return { ok: true, approved: false, actionKind: top?.cls.actionKind };
}

/** A fresh operation id for one gated execution. */
export function newFinalActionOpId(): string {
  return `op_${randomUUID()}`;
}

// Results the runtime itself returns before any input reaches the page.
const PRE_PRESS_RESULT = /^ERROR: (STALE \(observe again\)|UNSUPPORTED FORM|BLOCKED \(manual only\)|NEEDS APPROVAL):|^ERROR: No browser session\.|^ERROR: Recovered the in-house browser mapping, but this action needs a fresh browser_observe first\. No action was sent\./;

/**
 * Settle a reservation once its execution is terminal (Playwright lane and
 * other executors without a desktop-app op id): a definitive refusal before
 * any input releases the grant; anything else (done, an error after the
 * press may have happened) burns it.
 */
export function settleFinalActionReservation(reservation: FinalActionReservation | undefined, result: string): string {
  if (!reservation) return result;
  if (PRE_PRESS_RESULT.test(String(result || ''))) {
    releaseFinalActionReservation(reservation.approvalId, reservation.opId);
    return result;
  }
  burnFinalActionReservation(reservation.approvalId, reservation.opId);
  return result;
}

/** Note appended when a supplied grant was valid but not needed for an ordinary target. */
export const FINAL_ACTION_GRANT_UNUSED_NOTE = 'NOTE: this target is not a final action, so the approval was not needed and was not used.';

/**
 * Playwright snapshot refs carry only snapshot text, which page content can
 * forge, so a Playwright ref drag cannot be authorized while the gate is on
 * (approved or not). '' = allowed.
 */
export function playwrightRefDragRefusal(refs: unknown[], mode?: FinalActionGateMode): string {
  if (!refs.some((r) => r != null && r !== '')) return '';
  if ((mode || resolveFinalActionGateMode()) === 'off') return '';
  return finalActionOutcomeLine('blocked', 'browser_drag by from_ref/to_ref is refused in this browser while the final-action gate is on (its refs cannot be bound to a verified element). Nothing was sent. Ask the user to do this drag.');
}

export function finalActionApprovalId(args: Record<string, any> | undefined): string {
  return String(args?.final_action_approval_id || args?.finalActionApprovalId || '').trim();
}
