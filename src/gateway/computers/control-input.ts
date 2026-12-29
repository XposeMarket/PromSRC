/** What the screen and the browser share: a picture, and how keys are written. */
import { ComputerError } from './protocol';

export type Bounds = { left: number; top: number; width: number; height: number };
export type Window = { id: number; title: string; app: string; bounds: Bounds; active: boolean };
export type Look = { image: string; mime: 'image/png' | 'image/jpeg'; bounds: Bounds; windows?: Window[];
  /** Set when the picture is of one window. */
  window?: { id: number; bounds: Bounds } };

/** "ctrl+shift+s" as the key and what is held with it. */
export function parseKeys(text: unknown): { key: string; modifiers: Array<'ctrl' | 'shift' | 'alt' | 'cmd'> } {
  const names: Record<string, 'ctrl' | 'shift' | 'alt' | 'cmd'> = { ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', option: 'alt', cmd: 'cmd', command: 'cmd', meta: 'cmd', win: 'cmd' };
  const aliases: Record<string, string> = { plus: '+', return: 'enter', esc: 'escape', del: 'delete', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right', pgup: 'pageup', pgdn: 'pagedown', spacebar: 'space' };
  // The plus key itself is written as in "ctrl++".
  const parts = String(text || '').trim().toLowerCase().replace(/(^|\+)\+$/, '$1plus').split('+').map((part) => part.trim());
  const last = parts.pop();
  if (!last || last.length > 20 || parts.some((part) => !names[part])) throw new ComputerError('bad_request', 'Give keys like "enter", "ctrl+s" or "cmd+shift+4".');
  return { key: aliases[last] || last, modifiers: [...new Set(parts.map((part) => names[part]))] };
}
