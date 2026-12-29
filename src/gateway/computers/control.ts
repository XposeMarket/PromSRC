/**
 * The screen, mouse, keyboard and a browser of this computer, for the one chat
 * the owner let use them. Requests arrive signed by Home and run one at a time.
 * Each belongs to a session. When Home ends it, or the connection drops, whatever
 * still waits is refused and everything opened for it is closed. The person at
 * this computer comes first: while they use it, nothing is clicked or typed.
 */
import { execFile, spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Browser } from './control-browser';
import { parseKeys, type Bounds, type Look, type Window } from './control-input';
import { screenLocked } from './health';
import { jobEnv } from './processes';
import { ComputerError, sha256 } from './protocol';

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Nothing is clicked or typed until the mouse and keyboard have been still for this long, whoever used them. */
const STILL_MS = 2_000;
const CHUNK = 100;
const number = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 100_000) throw new ComputerError('bad_request', `Give a number for ${what}.`);
  return Math.round(value);
};
/** Windows numbers its windows much higher than any place on a screen. */
const windowId = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new ComputerError('bad_request', 'Give the number of a window from the last answer.');
  return value as number;
};

export interface ScreenHelper { readonly dead: boolean; call(method: string, params?: object): Promise<any>; close(): void }

/** The small native program that can see and touch the screen. One JSON message per line in each direction. */
class Helper implements ScreenHelper {
  private child: ChildProcess;
  private seq = 0;
  private buffer = '';
  private readonly open = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  dead = false;

  constructor(file: string) {
    this.child = spawn(file, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: jobEnv() });
    this.child.stdout!.setEncoding('utf8');
    this.child.stdout!.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (let end = this.buffer.indexOf('\n'); end >= 0; end = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        let message: any;
        try { message = JSON.parse(line); } catch { continue; }
        const waiting = this.open.get(Number(message?.id));
        if (!waiting) continue;
        this.open.delete(Number(message.id));
        clearTimeout(waiting.timer);
        if (message.error) waiting.reject(new ComputerError(message.error.code === 2 ? 'no_permission' : 'failed', `${message.error.message}${message.error.data?.remedy ? `. ${message.error.data.remedy}` : ''}`));
        else waiting.resolve(message.result);
      }
    });
    this.child.on('exit', () => this.stopped());
    this.child.on('error', () => this.stopped());
    for (const stream of [this.child.stdin!, this.child.stdout!]) stream.on('error', () => { /* reported by exit */ });
  }

  private stopped(): void {
    this.dead = true;
    for (const waiting of this.open.values()) { clearTimeout(waiting.timer); waiting.reject(new ComputerError('failed', 'The screen helper stopped. Try again.')); }
    this.open.clear();
  }

  call(method: string, params: object = {}): Promise<any> {
    if (this.dead) return Promise.reject(new ComputerError('failed', 'The screen helper is not running.'));
    const id = (this.seq += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.open.delete(id); reject(new ComputerError('failed', 'The screen did not answer in time.')); }, 30_000);
      this.open.set(id, { resolve, reject, timer });
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  close(): void { this.child.kill(); this.stopped(); }
}

const run = (file: string, args: string[], extra: Record<string, string> = {}): Promise<string> => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 20_000, env: { ...jobEnv(), ...extra } }, (error, stdout, stderr) => (error ? reject(new ComputerError('failed', (String(stderr).trim() || error.message).slice(0, 300))) : resolve(String(stdout))));
});

/** Milliseconds since the mouse or keyboard was last used on a Mac. */
async function macIdle(): Promise<number> {
  const found = /"HIDIdleTime"\s*=\s*(\d+)/.exec(await run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4']).catch(() => ''));
  return found ? Number(found[1]) / 1e6 : NaN;
}

/** What tests put in place of the real computer. */
export type Parts = { platform: string; locked: () => Promise<boolean | null>; helper: (file: string) => ScreenHelper; idle: (helper: ScreenHelper) => Promise<number>; notify: boolean; stillMs: number };

export class Control {
  private session = '';
  private over = new AbortController();
  /** Sessions Home ended. A request that was still on its way must not start one again. */
  private readonly ended = new Set<string>();
  private shut = false;
  private helper: { sha: string; process: ScreenHelper } | null = null;
  private browser: Browser | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private closing: Promise<unknown> = Promise.resolve();
  private readonly parts: Parts;
  private readonly windows: boolean;

  constructor(private readonly dir: string, private readonly log: (line: string) => void, parts: Partial<Parts> = {}) {
    this.parts = { platform: process.platform, locked: screenLocked, helper: (file) => new Helper(file), idle: async (helper) => (this.windows ? Number((await helper.call('user_input_state')).idleMs) : macIdle()), notify: true, stillMs: STILL_MS, ...parts };
    this.windows = this.parts.platform === 'win32';
    Browser.clean(dir);
  }

  /** Someone has this screen. Home ends the session when it is no longer used. */
  get active(): boolean { return this.waiting > 0 || this.session !== ''; }

  /** One at a time: two requests must never click at once. Ending does not wait for its turn. */
  perform(kind: string, params: any, alive: () => void): Promise<unknown> {
    const session = String(params?.session || '');
    if (!/^[a-f0-9-]{36}$/.test(session)) return Promise.reject(new ComputerError('bad_request', 'The request has no session.'));
    if (kind === 'control.end') {
      this.forget(session);
      if (session === this.session) this.end();
      return Promise.resolve({});
    }
    const gone = (): ComputerError => new ComputerError('ended', 'The use of this screen was stopped.');
    if (this.shut || this.ended.has(session)) return Promise.reject(gone());
    if (session !== this.session) { this.end(); this.session = session; this.over = new AbortController(); }
    const { signal } = this.over;
    const still = (): void => { if (signal.aborted) throw gone(); alive(); };
    const work = async (): Promise<unknown> => {
      still();
      try {
        if (kind === 'control.helper') { await this.install(params); return {}; }
        if (kind === 'control.browser') return await (this.browser ||= new Browser(this.dir)).perform(params, still);
        if (kind === 'control.screen') return await this.screen(params, still);
        throw new ComputerError('unsupported', 'This computer does not know that request. Update the program there.');
      } catch (error) {
        // What stopping it broke on the way is not worth telling.
        if (signal.aborted) throw gone();
        throw error;
      }
    };
    this.waiting += 1;
    const next = this.queue.then(work).finally(() => { this.waiting -= 1; });
    this.queue = next.catch(() => { /* reported to its own caller */ });
    return next;
  }

  private forget(session: string): void {
    this.ended.add(session);
    if (this.ended.size > 500) this.ended.delete(this.ended.values().next().value!);
  }

  /** Takes effect at once: what waits is refused, and what was opened is closed. */
  end(): void {
    if (this.session) this.forget(this.session);
    this.session = '';
    this.over.abort();
    this.helper?.process.close();
    this.helper = null;
    if (this.browser) this.closing = Promise.all([this.closing, this.browser.close()]);
    this.browser = null;
  }

  /** For good, when this program stops or is replaced. Resolves when nothing it opened is left, or after a few seconds. */
  async shutDown(): Promise<void> { this.shut = true; this.end(); await Promise.race([this.closing, pause(8_000)]); }

  // ---- the native helper ---------------------------------------------------

  private file(sha: string): string { return path.join(this.dir, 'tools', `screen-${sha.slice(0, 16)}${this.windows ? '.exe' : ''}`); }

  /** Home's copy. The request it came in was signed, so its content is what Home sent. */
  private async install(params: any): Promise<void> {
    const data = Buffer.from(String(params.data || ''), 'base64');
    if (!data.length || sha256(data) !== params.sha256) throw new ComputerError('altered', 'The screen helper arrived altered.');
    const file = this.file(params.sha256);
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}`;
    await fs.promises.writeFile(temp, data, { mode: 0o700 });
    await fs.promises.rename(temp, file);
  }

  private async open(sha: unknown, still: () => void): Promise<ScreenHelper> {
    if (!this.windows && this.parts.platform !== 'darwin') throw new ComputerError('unsupported', 'The screen of a Linux computer cannot be controlled. Its browser can.');
    const wanted = typeof sha === 'string' && /^[a-f0-9]{64}$/.test(sha) ? sha : '';
    if (this.helper && !this.helper.process.dead && this.helper.sha === wanted) return this.helper.process;
    this.helper?.process.close();
    this.helper = null;
    let file = '';
    if (wanted) {
      file = this.file(wanted);
      const data = await fs.promises.readFile(file).catch(() => null);
      if (!data || sha256(data) !== wanted) throw new ComputerError('need_helper', 'The screen helper is not here yet.');
    } else {
      // Home has none for this kind of computer. The Prometheus app brings its own.
      const app = this.windows ? path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Prometheus', 'resources', 'prometheus-desktop-helper.exe') : '/Applications/Prometheus.app/Contents/Resources/prometheus-desktop-helper';
      if (!fs.existsSync(app)) throw new ComputerError('unsupported', 'Controlling this screen needs the Prometheus app installed on that computer. Its browser can be used without it.');
      file = app;
    }
    // Reading it took a moment. A helper started after the end would stay behind.
    still();
    this.helper = { sha: wanted, process: this.parts.helper(file) };
    return this.helper.process;
  }

  // ---- the screen ----------------------------------------------------------

  private async context(helper: ScreenHelper): Promise<Window[]> {
    const context = await helper.call(this.windows ? 'desktop_context' : 'gatherContext', { includeWindows: 1 });
    const active = Number(context.activeWindow?.handle) || 0;
    return (Array.isArray(context.windows) ? context.windows : []).slice(0, 60).map((item: any) => ({
      id: Number(item.handle) || 0, title: String(item.title || '').slice(0, 160), app: String(item.appDisplayName || item.processName || '').slice(0, 60), active: Number(item.handle) === active,
      bounds: { left: Number(item.left) || 0, top: Number(item.top) || 0, width: Number(item.width) || 0, height: Number(item.height) || 0 },
    }));
  }

  private async look(helper: ScreenHelper, only?: unknown): Promise<Look> {
    const windows = await this.context(helper);
    const chosen = only === undefined ? null : windows.find((item) => item.id === windowId(only));
    if (only !== undefined && !chosen) throw new ComputerError('not_found', 'That window is not open any more. Look again.');
    const shot = await helper.call('capture', chosen ? (this.windows ? { kind: 'window', handle: chosen.id } : { kind: 'region', ...chosen.bounds }) : { kind: 'primary' });
    const data = shot.pngBase64 ? Buffer.from(shot.pngBase64, 'base64') : await fs.promises.readFile(shot.pngPath);
    if (shot.pngPath) await fs.promises.rm(shot.pngPath, { force: true });
    return { image: data.toString('base64'), mime: 'image/png', bounds: shot.bounds, windows, window: chosen ? { id: chosen.id, bounds: chosen.bounds } : undefined };
  }

  /**
   * Refuses unless it is certain that the screen is open and nobody is using it.
   * The system does not say whether a person or a program made the last input. So
   * this waits until the last one is old enough, and any new one meanwhile is a person's.
   */
  private async free(helper: ScreenHelper): Promise<void> {
    const { stillMs } = this.parts;
    let idle = await this.parts.idle(helper).catch(() => NaN);
    if (idle < stillMs) { await pause(stillMs - Math.max(0, idle) + 30); idle = await this.parts.idle(helper).catch(() => NaN); }
    // After the wait, because it may have locked itself meanwhile.
    const locked = await this.parts.locked();
    if (locked) throw new ComputerError('locked', 'The screen is locked, so nothing can be done on it. Someone has to unlock it there. The browser actions still work.');
    if (locked === null || !Number.isFinite(idle)) throw new ComputerError('unsure', 'It could not be told whether someone is using that computer, so nothing was done.');
    if (idle < stillMs) throw new ComputerError('person_active', 'Someone is using the mouse or keyboard there right now, so nothing was done. Wait a little, or ask them.');
  }

  private async tell(who: string): Promise<void> {
    const text = `${who || 'A Prometheus chat'} is using this screen. Use the mouse or keyboard to pause it.`;
    this.log(text);
    if (!this.parts.notify) return;
    await (this.windows
      ? run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(8000,'Prometheus',$env:PROM_TEXT,'Info'); Start-Sleep 8; $n.Dispose()"], { PROM_TEXT: text })
      : run('/usr/bin/osascript', ['-e', 'display notification (system attribute "PROM_TEXT") with title "Prometheus"'], { PROM_TEXT: text })).catch(() => { /* the log has it */ });
  }

  private async screen(params: any, still: () => void): Promise<Look> {
    const locked = await this.parts.locked();
    if (locked) throw new ComputerError('locked', 'The screen is locked, so nothing can be seen or done on it. Someone has to unlock it there. The browser actions still work.');
    const fresh = !this.helper;
    const helper = await this.open(params.helper, still);
    if (fresh) void this.tell(String(params.who || '').replace(/[\x00-\x1f]/g, ' ').slice(0, 80));
    if (params.do === 'see') return this.look(helper, params.window);
    const before = params.do === 'open' ? (await this.context(helper)).map((item) => item.id) : [];
    await this.free(helper);
    // The picture was of one window. Someone may have moved it or put another in front since.
    if (params.from) {
      const all = await this.context(helper);
      const now = all.find((item) => item.id === Number(params.from.id));
      const same = now && (Object.keys(now.bounds) as Array<keyof Bounds>).every((side) => now.bounds[side] === Number(params.from.bounds?.[side]));
      if (!same || !now.active) throw new ComputerError('stale', 'That window moved or is not in front any more, so nothing was clicked. Use focus with its number, then look again.');
      // Front to back, so the first one at that point is the one that would be hit.
      const inside = ({ bounds }: Window, x: unknown, y: unknown): boolean => Number(x) >= bounds.left && Number(x) < bounds.left + bounds.width && Number(y) >= bounds.top && Number(y) < bounds.top + bounds.height;
      if (all.find((item) => inside(item, params.x, params.y))?.id !== now.id) throw new ComputerError('stale', 'Another window covers that place, so nothing was clicked. Look at the whole screen.');
    }
    still();
    await this.act(helper, params, still);
    if (params.do === 'open') await this.bringNew(helper, before, still); else await pause(450);
    still();
    return this.look(helper);
  }

  /** An app started by a program often opens behind the others, and some take a while. An app that was already open has no new window. */
  private async bringNew(helper: ScreenHelper, before: number[], still: () => void): Promise<void> {
    for (const end = Date.now() + 8_000; Date.now() < end;) {
      await pause(500);
      still();
      const window = (await this.context(helper)).find((item) => !before.includes(item.id));
      if (!window) continue;
      // The person may have come back while it was starting. Then it stays where it is.
      try { await this.free(helper); } catch { return; }
      still();
      if (!window.active) await helper.call(this.windows ? 'focus_window' : 'focusWindow', { handle: window.id }).catch(() => { /* the picture shows where it is */ });
      await pause(700);
      return;
    }
  }

  private async act(helper: ScreenHelper, params: any, still: () => void): Promise<void> {
    const at = (): { x: number; y: number } => ({ x: number(params.x, 'x'), y: number(params.y, 'y') });
    const button = ['left', 'right', 'middle'].includes(params.button) ? params.button : 'left';
    if (params.do === 'click') {
      const repeat = params.double === true ? 2 : 1;
      if (!this.windows) await helper.call('movePointer', at());
      await helper.call('click', { ...at(), button, repeat, modifiers: [], overlay: 1 });
    } else if (params.do === 'type') {
      const text = String(params.text ?? '');
      if (!text || text.length > 5_000) throw new ComputerError('bad_request', 'Give between 1 and 5,000 characters to type.');
      // In short pieces, so stopping it, another window coming to the front, or a person moving the mouse ends long text on the way.
      // The system's own answer for the window in front: dialogs are not in the list of windows.
      const place = async (): Promise<string> => {
        const front = Number((await helper.call(this.windows ? 'desktop_context' : 'gatherContext', { includeWindows: 0 })).activeWindow?.handle) || 0;
        if (!front) throw new ComputerError('unsure', 'It could not be told which window is in front, so typing stopped. Look again.');
        return JSON.stringify([front, this.windows ? (await helper.call('user_input_state')).cursor : null]);
      };
      const all = [...text], start = all.length > CHUNK ? await place() : '';
      for (let at = 0; at < all.length; at += CHUNK) {
        still();
        if (at && await place() !== start) throw new ComputerError('person_active', `Someone moved the mouse there or another window came to the front, so typing stopped after ${at} characters.`);
        const piece = all.slice(at, at + CHUNK).join('');
        await helper.call(this.windows ? 'type_text' : 'typeText', this.windows ? { textBase64: Buffer.from(piece, 'utf8').toString('base64') } : { text: piece });
      }
    } else if (params.do === 'key') {
      const { key, modifiers } = parseKeys(params.keys);
      if (this.windows) await helper.call('press_key', { key, ctrl: modifiers.includes('ctrl') || modifiers.includes('cmd') ? 1 : 0, shift: modifiers.includes('shift') ? 1 : 0, alt: modifiers.includes('alt') ? 1 : 0 });
      else await helper.call('pressKey', { key, modifiers });
    } else if (params.do === 'scroll') {
      const steps = Math.max(-50, Math.min(50, number(params.amount ?? 3, 'amount')));
      if (this.windows) await helper.call('scroll', { ...at(), deltaX: 0, deltaY: -steps * 120 });
      else { await helper.call('movePointer', at()); await helper.call('scroll', { deltaX: 0, deltaY: -steps * 60 }); }
    } else if (params.do === 'drag') {
      await helper.call('drag', { fromX: at().x, fromY: at().y, toX: number(params.to_x, 'to_x'), toY: number(params.to_y, 'to_y'), steps: 24 });
    } else if (params.do === 'focus') {
      const done = await helper.call(this.windows ? 'focus_window' : 'focusWindow', { handle: windowId(params.window) });
      if (done.focused !== true && done.ok !== true) throw new ComputerError('failed', 'That window could not be brought to the front.');
    } else if (params.do === 'open') {
      const what = String(params.app || '').trim();
      if (!what || what.length > 400 || /[\x00-\x1f]/.test(what)) throw new ComputerError('bad_request', 'Name an app, or give a web address.');
      const address = /^https?:\/\//i.test(what);
      if (this.windows) await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:PROM_OPEN'], { PROM_OPEN: what });
      else await run('/usr/bin/open', address ? [what] : ['-a', what]);
    } else throw new ComputerError('bad_request', 'That screen action does not exist.');
  }
}
