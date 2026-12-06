/**
 * Page dialogs (alert / confirm / prompt / beforeunload) in the in-app browser.
 *
 * The desktop app answers every dialog immediately so a hidden tab never
 * wedges (alert OK, confirm and prompt Cancel, beforeunload Leave) and reports
 * each one. A browser_act call may choose the answer (dialog:"accept"|"dismiss",
 * dialog_text). That answer is never armed up front: it rides on the action's
 * own input operation (inapp-final-action.ts callInAppInput), so the desktop
 * app arms it only for input the final-action gate allowed, only on that tab,
 * and clears it when that operation ends. A refused action arms nothing.
 * Only the main page's own verified confirm()/prompt() can use the answer
 * (electron/native-browser-dialogs.js, #1116); confirms from embedded frames
 * and every alert/beforeunload keep their default answer.
 * The reports are appended to the next browser tool result, so the agent
 * always learns that a dialog appeared and how it was answered.
 */
import { getInHouseSession, takeInHouseDialogNotes } from './inhouse.js';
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
 * The dialog answer this tool call asked for, to be scoped to its own input
 * operation (no RPC here). note = '' when there is nothing to say.
 */
export function inHouseDialogAnswerForTool(name: string, args: any, sessionId: string): { answer: InHouseDialogAnswer | null; note: string } {
  if (!DIALOG_ACTION_TOOLS.has(String(name))) return { answer: null, note: '' };
  const answer = requestedInHouseDialogAnswer(args);
  if (!answer) return { answer: null, note: '' };
  if ('error' in answer) return { answer: null, note: `NOTE: ${answer.error} Dialogs keep their default answer.` };
  if (!getInHouseSession(resolveSessionId(sessionId))) {
    return { answer: null, note: 'NOTE: dialog/dialog_text apply to the in-app browser only; this browser dismisses page dialogs automatically.' };
  }
  return { answer, note: '' };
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
