// Title metadata requested on an already necessary assistant response. This module has
// no provider client, tools, timers or access to any session other than its owner.
import { autoNameSession, getLoadedSession } from '../../../session';

const PREFIX = '[[prom-title:';
const MAX_HEADER = 100;
// Sent on every turn until a name sticks. It used to say "optional, you may" and
// list uncertainty as a reason to skip, so models skipped it in ~3 of 4 chats
// (Dec 2026 audit) and the sidebar fell back to the first words of the message.
// The template and example names are rejected if copied verbatim as a title.
const TITLE_PLACEHOLDER = 'Name In 3 To 7 Words';
const TITLE_EXAMPLE = 'E36 Rear Brake Upgrade';
export const TITLE_HINT = [
  `[CHAT NAME] This chat has no name yet. Name it in this reply: make the very first line of your first text exactly ${PREFIX}${TITLE_PLACEHOLDER}]] followed by a newline, then write your normal answer.`,
  `Example first line: ${PREFIX}${TITLE_EXAMPLE}]]`,
  'Name the user\'s actual topic in Title Case (3–7 words, no quotes, no secrets or personal details). A best guess is fine; a later turn cannot rename it. Prometheus strips this line before display, so the user never sees it.',
  'Skip it only for a bare greeting with no topic, or when the user asked for exact-format output (code only, JSON only, a single word). Never reply with only the name and never call a tool for it.',
].join('\n');

const MAX_LEAD = 16;

function titleValue(line: string): string {
  if (!line.endsWith(']]') || line.length > MAX_HEADER) return '';
  const title = line.slice(PREFIX.length, -2).trim().replace(/ +/g, ' ');
  if (!title || title.length > 60 || /[\p{C}\p{Zl}\p{Zp}<>\[\]@\\]/u.test(title) || !/[\p{L}\p{N}]/u.test(title)) return '';
  const lower = title.toLowerCase();
  if (lower === TITLE_PLACEHOLDER.toLowerCase() || lower === TITLE_EXAMPLE.toLowerCase()) return '';
  if (/^(?:short specific topic|new chat|untitled|greeting|hello|hey|hi|conversation)$/i.test(title) || /\b(?:sk-|gh[pousr]_|AKIA)[\w-]{8,}/i.test(title)) return '';
  return title;
}

type Phase = 'lead' | 'header' | 'await' | 'trail' | 'body';

// A marker line held this long with no ]] or newline is answer text, not a name.
const MAX_HOLD = 1000;

// Before the reserved prefix only a short whitespace run and one optional ** may
// appear. Anything else that cannot become the prefix is released at once.
function leadInfo(s: string): { state: 'need' | 'miss' | 'match'; start: number; bold: boolean } {
  const ws = /^\s*/.exec(s)![0].length;
  if (ws > MAX_LEAD) return { state: 'miss', start: 0, bold: false };
  let start = ws, bold = false;
  if (s.startsWith('**', start)) { bold = true; start += 2; }
  else if (s.slice(start) === '*') return { state: 'need', start, bold };
  const rest = s.slice(start);
  if (rest.length < PREFIX.length) return { state: PREFIX.startsWith(rest) ? 'need' : 'miss', start, bold };
  return { state: rest.startsWith(PREFIX) ? 'match' : 'miss', start, bold };
}

// The words of a marker line without the reserved marker itself.
function markerText(fromPrefix: string): string {
  return fromPrefix.slice(PREFIX.length).replace(/^[ \t]+/, '');
}

// A short unclosed marker line is a forgotten ]] only when it reads as a title:
// a valid title that does not end a sentence.
function looksLikeTitle(line: string): boolean {
  return titleValue(PREFIX + line + ']]') !== '' && !/[.?!]$/.test(line.trim());
}

// One assistant item. A header ends at the first ]] before a newline; a valid
// title is kept as the name and text after it streams at once. A title that is
// over-long (or invalid) is dropped, but the text after its ]] is still answer
// text and is kept. A marker line that never closes must not take the answer with
// it: a short title-like line followed by more text is a forgotten ]] and is
// dropped, any other unclosed line is shown without the marker, and a long
// unclosed line is released once it passes MAX_HOLD.
class ItemHeader {
  private phase: Phase = 'lead';
  private held = '';
  private start = 0;
  private bold = false;
  private line = '';
  private eol = '\n';
  reserved = false;
  title = '';
  push(text: string): string {
    if (!text || this.phase === 'body') return text;
    this.held += text;
    if (this.phase === 'lead') {
      const info = leadInfo(this.held);
      if (info.state === 'need') return '';
      if (info.state === 'miss') return this.release();
      this.phase = 'header';
      this.reserved = true;
      this.start = info.start;
      this.bold = info.bold;
    }
    if (this.phase === 'header') return this.header();
    if (this.phase === 'await') return this.await();
    return this.trail();
  }
  close(): string {
    let tail = '';
    if (this.phase === 'lead') {
      const reserved = /^\s*(?:\*\*)?\[\[prom-/.test(this.held);
      this.reserved ||= reserved;
      if (!reserved) tail = this.held;
    } else if (this.phase === 'header') {
      // The reply ended on a marker line with no ]] and no newline (header() ends
      // the header at any ]] before a newline), so the line is answer text.
      tail = markerText(this.held.slice(this.start));
    } else if (this.phase === 'await') {
      tail = this.line;
    }
    this.phase = 'body';
    this.held = '';
    return tail;
  }
  private release(text = this.held): string {
    this.held = '';
    this.phase = 'body';
    return text;
  }
  private header(): string {
    const close = this.held.indexOf(']]', this.start);
    const nl = this.held.indexOf('\n', this.start);
    // Any ]] before the first newline ends the header. An over-long one is dropped
    // by titleValue, and the text after it goes through trail(), so nothing is lost.
    // It counts only inside the MAX_HOLD window, so one-shot and char-by-char input
    // take the same path.
    if (close >= 0 && close + 2 - this.start <= MAX_HOLD + 1 && (nl < 0 || close < nl)) {
      this.title = titleValue(this.held.slice(this.start, close + 2));
      this.held = this.held.slice(close + 2);
      this.phase = 'trail';
      return this.trail();
    }
    if (nl >= 0) {
      const line = this.held.slice(this.start, nl);
      if (line.length > MAX_HEADER) return this.release(markerText(this.held.slice(this.start)));
      this.eol = line.endsWith('\r') ? '\r\n' : '\n';
      this.line = markerText(line).replace(/\r$/, '');
      this.held = this.held.slice(nl + 1);
      this.phase = 'await';
      return this.await();
    }
    if (this.held.length - this.start > MAX_HOLD) return this.release(markerText(this.held.slice(this.start)));
    return '';
  }
  // After a short unclosed marker line: a line that reads like a title (and does not
  // end a sentence) was a forgotten ]] and is dropped. Any other line is answer text,
  // so it is released with its line break and the rest exactly as received.
  private await(): string {
    if (!/\S/.test(this.held)) return '';
    if (looksLikeTitle(this.line)) return this.release(this.held.replace(/^(?:[ \t]*\r?\n)+/, ''));
    return this.release(this.line + this.eol + this.held);
  }

  // After a valid header: an optional closing ** (bold form), then one space, or
  // one line break plus one blank line. Waits only for the few chars that decide.
  private trail(): string {
    const s = this.held;
    let i = 0;
    if (this.bold) {
      if (s.startsWith('**')) i = 2;
      else if ('**'.startsWith(s)) return '';
    }
    const rest = s.slice(i);
    let skip = 0;
    if (rest.startsWith(' ')) skip = 1;
    else if (rest === '' || rest === '\r') return '';
    else if (rest.startsWith('\n') || rest.startsWith('\r\n')) {
      skip = rest[0] === '\n' ? 1 : 2;
      const after = rest.slice(skip);
      if (after === '' || after === '\r') return '';
      if (after.startsWith('\n')) skip += 1;
      else if (after.startsWith('\r\n')) skip += 2;
    }
    this.phase = 'body';
    this.held = '';
    return rest.slice(skip);
  }
}

export class TitlePass {
  private item = new ItemHeader();
  private offsets: number[] = [];
  private length = 0;
  private streamedTitle = '';
  push(delta: string): string { this.length += delta.length; return this.item.push(delta); }
  endItem(): string {
    const tail = this.item.close();
    this.streamedTitle ||= this.item.title;
    return tail;
  }
  startItem(): string {
    const tail = this.endItem();
    if (this.length && this.offsets.at(-1) !== this.length) this.offsets.push(this.length);
    this.item = new ItemHeader();
    return tail;
  }
  finish(raw: string): { text: string; title: string; markerOnly: boolean } {
    // Some adapters return just the final item instead of all streamed items.
    // In that case it is its own item; never scan arbitrary body text for tags.
    const starts = raw.length === this.length ? [0, ...this.offsets] : [0];
    let text = '', title = '', reserved = false;
    for (let i = 0; i < starts.length; i++) {
      const item = new ItemHeader();
      text += item.push(raw.slice(starts[i], starts[i + 1])) + item.close();
      reserved ||= item.reserved;
      title ||= item.title;
    }
    return { text, title: title || this.streamedTitle, markerOnly: reserved && !text.trim() };
  }
}

export function beginChatTitle(sessionId: string, message: string) {
  const owner = getLoadedSession(sessionId);
  if (!owner || owner.autoTitleLocked || owner.externalAgent || owner.externalImport || message.includes(PREFIX)) return undefined;
  let candidate = '';
  return {
    offer(title: string) { candidate ||= title; },
    commit(): string | undefined {
      return candidate && autoNameSession(sessionId, candidate, owner) ? candidate : undefined;
    },
  };
}
