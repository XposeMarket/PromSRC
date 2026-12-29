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
/** Someone who touched the mouse or keyboard this recently is using the computer. */
const PERSON_MS = 2_500;
/** How exact the system's own clock for the last input is. */
const TICK_MS = 40;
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
export type Parts = { platform: string; locked: () => Promise<boolean | null>; helper: (file: string) => ScreenHelper; idle: (helper: ScreenHelper) => Promise<number>; notify: boolean };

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
  /** The system's time of the last input right after this program's own. Anything later was a person. */
  private mark = 0;
  private usedAt = 0;
  private readonly parts: Parts;
  private readonly windows: boolean;

  constructor(private readonly dir: string, private readonly log: (line: string) => void, parts: Partial<Parts> = {}) {
    this.parts = { platform: process.platform, locked: screenLocked, helper: (file) => new Helper(file), idle: async (helper) => (this.windows ? Number((await helper.call('user_input_state')).idleMs) : macIdle()), notify: true, ...parts };
    this.windows = this.parts.platform === 'win32';
    Browser.clean(dir);
  }

  /** In use, or used a moment ago. */
  get active(): boolean { return this.waiting > 0 || (this.session !== '' && Date.now() - this.usedAt < 120_000); }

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
      this.usedAt = Date.now();
      try {
        if (kind === 'control.helper') { await this.install(params); return {}; }
        if (kind === 'control.browser') return await (this.browser ||= new Browser(this.dir)).perform(params, still);
        if (kind === 'control.screen') return await this.screen(params, still);
        throw new ComputerError('unsupported', 'This computer does not know that request. Update the program there.');
      } catch (error) {
        // What stopping it broke on the way is not worth telling.
        if (signal.aborted) throw gone();
        throw error;
      } finally { this.usedAt = Date.now(); }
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
    this.browser?.close();
    this.browser = null;
  }

  /** For good, when this program stops or is replaced. */
  shutDown(): void { this.shut = true; this.end(); }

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

  /** Refuses unless it is certain that the screen is open and nobody is using it. */
  private async free(helper: ScreenHelper): Promise<void> {
    const locked = await this.parts.locked();
    if (locked) throw new ComputerError('locked', 'The screen is locked, so nothing can be done on it. Someone has to unlock it there. The browser actions still work.');
    const idle = await this.parts.idle(helper).catch(() => NaN);
    if (locked === null || !Number.isFinite(idle)) throw new ComputerError('unsure', 'It could not be told whether someone is using that computer, so nothing was done.');
    if (idle < PERSON_MS && Date.now() - idle > this.mark + TICK_MS) throw new ComputerError('person_active', 'Someone is using the mouse or keyboard there right now, so nothing was done. Wait a little, or ask them.');
  }

  /** Does one thing and remembers when, so that anything after it counts as a person. */
  private async own(helper: ScreenHelper, act: () => Promise<unknown>): Promise<void> {
    try { await act(); } finally {
      const idle = await this.parts.idle(helper).catch(() => NaN);
      if (Number.isFinite(idle)) this.mark = Math.max(this.mark, Date.now() - idle);
    }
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
    // The picture was of one window. Someone may have moved it or put another in front since.
    if (params.from) {
      const now = (await this.context(helper)).find((item) => item.id === Number(params.from.id));
      const same = now && (Object.keys(now.bounds) as Array<keyof Bounds>).every((side) => now.bounds[side] === Number(params.from.bounds?.[side]));
      if (!same || !now.active) throw new ComputerError('stale', 'That window moved or is not in front any more, so nothing was clicked. Use focus with its number, then look again.');
    }
    const before = params.do === 'open' ? (await this.context(helper)).map((item) => item.id) : [];
    await this.free(helper);
    still();
    await this.own(helper, () => this.act(helper, params));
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
      if (!window.active) await this.own(helper, () => helper.call(this.windows ? 'focus_window' : 'focusWindow', { handle: window.id })).catch(() => { /* the picture shows where it is */ });
      await pause(700);
      return;
    }
  }

  private async act(helper: ScreenHelper, params: any): Promise<void> {
    const at = (): { x: number; y: number } => ({ x: number(params.x, 'x'), y: number(params.y, 'y') });
    const button = ['left', 'right', 'middle'].includes(params.button) ? params.button : 'left';
    if (params.do === 'click') {
      const repeat = params.double === true ? 2 : 1;
      if (!this.windows) await helper.call('movePointer', at());
      await helper.call('click', { ...at(), button, repeat, modifiers: [], overlay: 1 });
    } else if (params.do === 'type') {
      const text = String(params.text ?? '');
      if (!text || text.length > 20_000) throw new ComputerError('bad_request', 'Give between 1 and 20,000 characters to type.');
      await helper.call(this.windows ? 'type_text' : 'typeText', this.windows ? { textBase64: Buffer.from(text, 'utf8').toString('base64') } : { text });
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
