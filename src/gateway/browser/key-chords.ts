/**
 * Paste-chord detection shared by every agent key path (in-app browser chords
 * and sequences, and the Playwright/CDP `key` string such as "Control+V").
 * A paste would put the user's own clipboard into the page, which a prompt
 * injection could use to leak it, so agents never send one. Type text with
 * browser_act(action:"type") instead.
 *
 * electron/native-browser-input.js keeps its own copy of this check as defence
 * in depth (plain JS in the Electron main process cannot import this module).
 */

const PASTE_KEY = /^(v|keyv)$/i;
const PASTE_MODIFIER_KEY = /^(control|ctrl|meta|cmd|command|controlormeta)$/i;
const INSERT_KEY = /^insert$/i;
const SHIFT_KEY = /^shift$/i;

export const PASTE_REFUSAL = 'paste shortcuts (Ctrl+V, Cmd+V, Shift+Insert) are not sent: they would paste the user\'s clipboard into the page. Type the text with browser_act(action:"type") instead.';

// Physical/alias modifier spellings (KeyboardEvent.code and OS names) that
// Playwright and CDP also accept: ControlLeft, MetaRight, OSLeft, ShiftLeft...
const PHYSICAL_MODIFIER: Array<[RegExp, string]> = [
  [/^(control|ctrl)(left|right)$/i, 'Control'],
  [/^(meta|os|super|win|windows|command|cmd)(left|right)?$/i, 'Meta'],
  [/^shift(left|right)$/i, 'Shift'],
  [/^(alt|option)(left|right)$/i, 'Alt'],
];

/** Canonical key name for the paste check: physical modifier spellings map to Control/Meta/Shift/Alt. */
export function canonicalKeyName(key: string): string {
  const name = String(key || '').trim();
  for (const [re, canonical] of PHYSICAL_MODIFIER) if (re.test(name)) return canonical;
  return name;
}

/** True when the held keys form a paste shortcut (Ctrl/Cmd+V, Shift+Insert). */
export function isPasteChord(keys: string[]): boolean {
  const names = (Array.isArray(keys) ? keys : []).map((k) => canonicalKeyName(String(k || '')));
  if (names.some((k) => PASTE_KEY.test(k)) && names.some((k) => PASTE_MODIFIER_KEY.test(k))) return true;
  if (names.some((k) => INSERT_KEY.test(k)) && names.some((k) => SHIFT_KEY.test(k))) return true;
  return false;
}

/** Split a Playwright-style key string ("Control+Shift+V") into its key names. */
export function splitKeyCombo(key: string): string[] {
  return String(key || '').split('+').map((part) => part.trim()).filter(Boolean);
}

/** Refusal text for a `key` string that is a paste chord, '' when it is allowed. */
export function pasteKeyRefusal(key: string): string {
  return isPasteChord(splitKeyCombo(key)) ? PASTE_REFUSAL : '';
}
