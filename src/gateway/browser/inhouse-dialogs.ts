/**
 * Page dialogs (alert / confirm / prompt / beforeunload) in the in-app browser.
 *
 * The desktop app answers every dialog immediately so a hidden tab never
 * wedges (alert OK, confirm and prompt Cancel, beforeunload Leave) and reports
 * each one. This module lets a browser_act call choose the answer up front
 * (dialog:"accept"|"dismiss", dialog_text) and appends the reports to the next
 * browser tool result, so the agent always learns that a dialog appeared and
 * how it was answered.
 */
import { callInHouseBrowser, getInHouseSession, takeInHouseDialogNotes } from './inhouse.js';
import { resolveSessionId } from './extraction.js';

/** Tools whose action can open a dialog, and so may carry dialog/dialog_text. */
const DIALOG_ACTION_TOOLS = new Set([
  'browser_click',
  'browser_vision_click',
  'browser_press_key',
  'browser_key',
  'browser_fill',
  'browser_type',
  'browser_vision_type',
  'browser_click_and_download',
]);

export type InHouseDialogAnswer = { accept: boolean; text?: string };

/** Reads dialog/dialog_text from tool args. Returns null when none was given. */
export function requestedInHouseDialogAnswer(args: any): InHouseDialogAnswer | null | { error: string } {
  const rawMode = args?.dialog;
  const rawText = args?.dialog_text ?? args?.dialogText;
  if ((rawMode == null || rawMode === '') && rawText == null) return null;
  const mode = String(rawMode ?? '').trim().toLowerCase();
  if (mode && !['accept', 'dismiss', 'ok', 'cancel'].includes(mode)) {
    return { error: `dialog must be "accept" or "dismiss" (got "${String(rawMode)}").` };
  }
  const dismiss = mode === 'dismiss' || mode === 'cancel';
  // dialog_text alone means "answer the prompt with this text".
  const accept = !dismiss && (mode === 'accept' || mode === 'ok' || rawText != null);
  return rawText != null && accept ? { accept, text: String(rawText) } : { accept };
}

/**
 * Arms the next dialog on the session's active in-app tab before the action
 * runs. Returns a note for the result ('' when nothing to say).
 */
export async function armInHouseDialogForTool(name: string, args: any, sessionId: string): Promise<string> {
  if (!DIALOG_ACTION_TOOLS.has(String(name))) return '';
  const answer = requestedInHouseDialogAnswer(args);
  if (!answer) return '';
  if ('error' in answer) return `NOTE: ${answer.error} Dialogs keep their default answer.`;
  const resolved = resolveSessionId(sessionId);
  if (!getInHouseSession(resolved)) {
    return 'NOTE: dialog/dialog_text apply to the in-app browser only; this browser dismisses page dialogs automatically.';
  }
  try {
    await callInHouseBrowser('dialog-arm', { sessionId: resolved, ...answer });
    return '';
  } catch (err: any) {
    return `NOTE: Could not set the dialog answer (${err?.message || err}); dialogs keep their default answer.`;
  }
}

/**
 * Appends pending dialog reports (and an arming note) to a browser tool's
 * text result. Non-text results leave the reports queued for the next call.
 */
export function withInHouseDialogNotes<T extends { result?: any }>(out: T, sessionId: string, extraNote = ''): T {
  if (!out || typeof out.result !== 'string') return out;
  const lines = [...(extraNote ? [extraNote] : []), ...takeInHouseDialogNotes(sessionId)];
  if (!lines.length) return out;
  return { ...out, result: `${out.result}\n${lines.join('\n')}` };
}
