// Claude's Ink UI sends terminal edits, NOT a transcript. For example, CSI 25 G
// can move past an unchanged character left on screen by the previous frame.
// Removing that escape would silently remove a character from a credential.
import type { Terminal } from '@xterm/headless';

export const SETUP_GEOMETRY = { cols: 400, rows: 60 };

export class ClaudeSetupScreen {
  private terminal: Terminal | null;
  private pending = 0;
  private afterDrain: (() => void) | null = null;

  constructor() {
    // Only a running setup-token flow needs a terminal. No shell, renderer,
    // links, clipboard, logging, or connection back to PTY input.
    const { Terminal: Headless } = require('@xterm/headless') as typeof import('@xterm/headless');
    this.terminal = new Headless({
      ...SETUP_GEOMETRY, allowProposedApi: true, scrollback: 60, logLevel: 'off', convertEol: true,
    });
  }

  write(chunk: string, onPaint: () => void): void {
    if (!this.terminal || !chunk) return;
    this.pending++;
    this.terminal.write(chunk, () => {
      if (--this.pending || !this.terminal) return;
      const done = this.afterDrain;
      this.afterDrain = null;
      if (done) done();
      else onPaint();
    });
  }

  // PTY exit can arrive before the parser runs the final write callback.
  drain(done: () => void): void {
    if (!this.terminal) return;
    if (this.pending) this.afterDrain = done;
    else done();
  }

  read(): string {
    if (!this.terminal || this.pending) return '';
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i)?.translateToString(true).trim();
      // Legacy output uses a blank row to end the credential before status text.
      lines.push(line || '');
    }
    return lines.join('\n').trim();
  }

  dispose(): void {
    this.afterDrain = null;
    this.terminal?.dispose();
    this.terminal = null;
  }
}

// Only accept the displayed field, with intact cells on every physical row.
// Never salvage a partial token by stripping arbitrary whitespace or by taking
// a regex match from the original series of cursor edits.
export function readClaudeSetupField(text: string): { value: string | null; issue: string } {
  const rows = text.split('\n').map(row => row.trim()).filter(Boolean);
  const labels = rows.map(row => row.replace(/\s+/g, ''));
  let start = -1;
  for (let i = 0; i < labels.length; i++) {
    if (/^YourOAuthtoken(?:\(validfor[^)]{1,40}\))?:$/i.test(labels[i])) start = i;
  }
  if (start < 0) return { value: null, issue: 'missing heading' };
  const end = labels.findIndex((label, i) => i > start && /^(?:Storethistokensecurely|Usethistokenbysetting)/i.test(label));
  if (end < 0) return { value: null, issue: 'incomplete screen' };
  const parts = rows.slice(start + 1, end);
  if (!parts.length) return { value: null, issue: 'empty field' };
  const value = parts.join('');
  if (parts.some(part => /\s/.test(part))) return { value: null, issue: 'incomplete terminal row' };
  if (!/^sk-ant-oat\d{2}-/.test(value)) return { value: null, issue: 'unexpected credential format' };
  if (value.slice(1).includes('sk-ant-')) return { value: null, issue: 'ambiguous field' };
  if (!/^sk-ant-oat\d{2}-[A-Za-z0-9_-]{40,512}$/.test(value)) return { value: null, issue: 'invalid credential shape' };
  return { value, issue: '' };
}
