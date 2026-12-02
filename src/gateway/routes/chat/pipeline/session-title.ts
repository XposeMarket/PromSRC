// Opt-in metadata on an already necessary assistant response. This module has
// no provider client, tools, timers or access to any session other than its owner.
import { autoNameSession, getLoadedSession } from '../../../session';

const PREFIX = '[[prom-title:';
const MAX_HEADER = 100;
export const TITLE_HINT = `Optional sidebar name: when the topic is clear, you may start your normal response with one line [[prom-title:Short Specific Topic]] then a newline. Use 3–7 words, no secrets or personal details. Skip for greetings, uncertainty, or exact-format output. Never send just a name or call a tool for it.`;

const MAX_LEAD = 16;

function titleValue(line: string): string {
  if (!line.endsWith(']]') || line.length > MAX_HEADER) return '';
  const title = line.slice(PREFIX.length, -2).trim().replace(/ +/g, ' ');
  if (!title || title.length > 60 || /[\p{C}\p{Zl}\p{Zp}<>\[\]@\\]/u.test(title) || !/[\p{L}\p{N}]/u.test(title)) return '';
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

// One assistant item. A header ends at the first ]] within MAX_HEADER; text after
// a valid header is ordinary text and streams at once. A marker that never closes
// must not take the answer with it: a short marker line followed by more text is
// a forgotten ]] and is dropped, an over-long one that does close is stripped,
// and anything else (the whole reply on that line, or a long unclosed line) is
// shown without the marker.
class ItemHeader {
  private phase: Phase = 'lead';
  private held = '';
  private start = 0;
  private bold = false;
  private line = '';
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
      // The reply ended on the marker line. Only an over-long header (it did
      // close) has nothing to show; otherwise that line was the answer.
      if (this.held.indexOf(']]', this.start) < 0) tail = markerText(this.held.slice(this.start));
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
    const limit = this.start + MAX_HEADER;
    const close = this.held.indexOf(']]', this.start);
    const nl = this.held.indexOf('\n', this.start);
    if (close >= 0 && close + 2 <= limit && (nl < 0 || close < nl)) {
      this.title = titleValue(this.held.slice(this.start, close + 2));
      this.held = this.held.slice(close + 2);
      this.phase = 'trail';
      return this.trail();
    }
    if (nl >= 0) {
      const line = this.held.slice(this.start, nl);
      const rest = this.held.slice(nl + 1);
      if (close >= 0 && close < nl) return this.release(rest); // over-long header: strip it
      if (line.length > MAX_HEADER) return this.release(markerText(this.held.slice(this.start)));
      this.line = markerText(line).replace(/\r$/, '');
      this.held = rest;
      this.phase = 'await';
      return this.await();
    }
    if (this.held.length - this.start > MAX_HOLD) return this.release(markerText(this.held.slice(this.start)));
    return '';
  }
  // After a short unclosed marker line: the first visible character decides
  // whether it was a forgotten ]] (more text follows) or the whole answer.
  private await(): string {
    if (!/\S/.test(this.held)) return '';
    return this.release(this.held.replace(/^(?:[ \t]*\r?\n)+/, ''));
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
