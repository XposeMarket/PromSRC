/**
 * The screen, mouse, keyboard and a browser of this computer, for the one chat
 * the owner let use them. Requests arrive signed by Home, one at a time. The
 * person at this computer always comes first: while they use the mouse or
 * keyboard, nothing is clicked or typed.
 */
import { execFile, spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Browser } from './control-browser';
import { parseKeys, type Look, type Window } from './control-input';
import { screenLocked } from './health';
import { jobEnv } from './processes';
import { ComputerError, sha256 } from './protocol';


const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Someone who touched the mouse or keyboard this recently is using the computer. */
const PERSON_MS = 2_500;
const number = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 100_000) throw new ComputerError('bad_request', `Give a number for ${what}.`);
  return Math.round(value);
};

/** Windows numbers its windows much higher than any place on a screen. */
const windowId = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new ComputerError('bad_request', 'Give the number of a window from the last answer.');
  return value as number;
};

/** The small native program that can see and touch the screen. One JSON message per line in each direction. */
class Helper {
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
        const waiting = this.open.get(Number(message.id));
        if (!waiting) continue;
        this.open.delete(Number(message.id));
        clearTimeout(waiting.timer);
        if (message.error) waiting.reject(new ComputerError(message.error.code === 2 ? 'no_permission' : 'failed', `${message.error.message}${message.error.data?.remedy ? `. ${message.error.data.remedy}` : ''}`));
        else waiting.resolve(message.result);
      }
    });
    const ended = (): void => {
      this.dead = true;
      for (const waiting of this.open.values()) { clearTimeout(waiting.timer); waiting.reject(new ComputerError('failed', 'The screen helper stopped. Try again.')); }
      this.open.clear();
    };
    this.child.on('exit', ended);
    this.child.on('error', ended);
    this.child.stdin!.on('error', () => { /* reported by exit */ });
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

  close(): void { this.dead = true; this.child.kill(); }
}

const run = (file: string, args: string[], extra: Record<string, string> = {}): Promise<string> => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 20_000, env: { ...jobEnv(), ...extra } }, (error, stdout, stderr) => (error ? reject(new ComputerError('failed', (String(stderr).trim() || error.message).slice(0, 300))) : resolve(String(stdout))));
});

export class Control {
  private helper: { sha: string; process: Helper } | null = null;
  private browser: Browser | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private lastInput = 0;
  private usedAt = 0;
  private told = false;
  private readonly windows = process.platform === 'win32';

  constructor(private readonly dir: string, private readonly log: (line: string) => void) {}

  /** In use, or used a moment ago. */
  get active(): boolean { return Date.now() - this.usedAt < 120_000 && (this.helper !== null || this.browser !== null); }

  /** One at a time: two requests must never click at once. */
  perform(kind: string, params: any, alive: () => void): Promise<unknown> {
    const work = async (): Promise<unknown> => {
      alive();
      if (kind === 'control.end') { this.end(); return {}; }
      this.usedAt = Date.now();
      try {
        if (kind === 'control.helper') { await this.install(params); return {}; }
        if (kind === 'control.browser') return await (this.browser ||= new Browser(path.join(this.dir, 'browser'))).perform(params, alive);
        if (kind === 'control.screen') return await this.screen(params, alive);
        throw new ComputerError('unsupported', 'This computer does not know that request. Update the program there.');
      } finally { this.usedAt = Date.now(); }
    };
    const next = this.queue.catch(() => { /* reported to its own caller */ }).then(work);
    this.queue = next;
    next.catch(() => { /* reported to its own caller */ });
    return next;
  }

  end(): void {
    this.helper?.process.close();
    this.helper = null;
    this.browser?.close();
    this.browser = null;
    this.told = false;
  }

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

  private async open(sha: unknown): Promise<Helper> {
    if (!this.windows && process.platform !== 'darwin') throw new ComputerError('unsupported', 'The screen of a Linux computer cannot be controlled. Its browser can.');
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
      for (const app of this.windows ? [path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Prometheus', 'resources', 'prometheus-desktop-helper.exe')] : ['/Applications/Prometheus.app/Contents/Resources/prometheus-desktop-helper']) if (fs.existsSync(app)) file = app;
      if (!file) throw new ComputerError('unsupported', 'Controlling this screen needs the Prometheus app installed on that computer. Its browser can be used without it.');
    }
    this.helper = { sha: wanted, process: new Helper(file) };
    return this.helper.process;
  }

  // ---- the screen ----------------------------------------------------------

  private async look(helper: Helper, only?: unknown): Promise<Look> {
    const context = await helper.call(this.windows ? 'desktop_context' : 'gatherContext', { includeWindows: 1 });
    const active = Number(context.activeWindow?.handle) || 0;
    const windows: Window[] = (Array.isArray(context.windows) ? context.windows : []).slice(0, 60).map((item: any) => ({
      id: Number(item.handle) || 0, title: String(item.title || '').slice(0, 160), app: String(item.appDisplayName || item.processName || '').slice(0, 60), active: Number(item.handle) === active,
      bounds: { left: Number(item.left) || 0, top: Number(item.top) || 0, width: Number(item.width) || 0, height: Number(item.height) || 0 },
    }));
    const chosen = only === undefined ? null : windows.find((item) => item.id === windowId(only));
    if (only !== undefined && !chosen) throw new ComputerError('not_found', 'That window is not open any more. Look again.');
    const shot = await helper.call('capture', chosen ? (this.windows ? { kind: 'window', handle: chosen.id } : { kind: 'region', ...chosen.bounds }) : { kind: 'primary' });
    const data = shot.pngBase64 ? Buffer.from(shot.pngBase64, 'base64') : await fs.promises.readFile(shot.pngPath);
    if (shot.pngPath) await fs.promises.rm(shot.pngPath, { force: true });
    return { image: data.toString('base64'), mime: 'image/png', bounds: shot.bounds, windows };
  }

  private async openWindows(helper: Helper): Promise<number[]> { return ((await helper.call(this.windows ? 'desktop_context' : 'gatherContext', { includeWindows: 1 })).windows || []).map((item: any) => Number(item.handle)); }

  /** An app started by a program often opens behind the others, and some take a while. An app that was already open has no new window. */
  private async bringNew(helper: Helper, before: number[]): Promise<void> {
    for (const end = Date.now() + 8_000; Date.now() < end;) {
      await pause(500);
      const handle = (await this.openWindows(helper)).find((id) => !before.includes(id));
      if (!handle) continue;
      await helper.call(this.windows ? 'focus_window' : 'focusWindow', { handle }).catch(() => { /* the picture shows where it is */ });
      this.lastInput = Date.now();
      await pause(700);
      return;
    }
  }

  /** How long ago a person used the mouse or keyboard here. What this program did itself does not count. */
  private async personHere(helper: Helper): Promise<boolean> {
    let idle = Infinity;
    if (this.windows) idle = Number((await helper.call('user_input_state')).idleMs);
    else { const found = /"HIDIdleTime"\s*=\s*(\d+)/.exec(await run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4']).catch(() => '')); if (found) idle = Number(found[1]) / 1e6; }
    return idle < PERSON_MS && Date.now() - idle > this.lastInput + 300;
  }

  private tell(who: string): void {
    if (this.told) return;
    this.told = true;
    const text = `${who || 'A Prometheus chat'} is using this screen. Use the mouse or keyboard to pause it.`;
    this.log(text);
    const shown = this.windows
      ? run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(8000,'Prometheus',$env:PROM_TEXT,'Info'); Start-Sleep 8; $n.Dispose()"], { PROM_TEXT: text })
      : run('/usr/bin/osascript', ['-e', 'display notification (system attribute "PROM_TEXT") with title "Prometheus"'], { PROM_TEXT: text });
    void shown.catch(() => { /* the log has it */ });
  }

  private async screen(params: any, alive: () => void): Promise<Look> {
    if (await screenLocked()) throw new ComputerError('locked', 'The screen is locked, so nothing can be seen or done on it. Someone has to unlock it there. The browser actions still work.');
    const helper = await this.open(params.helper);
    this.tell(String(params.who || '').replace(/[\x00-\x1f]/g, ' ').slice(0, 80));
    if (params.do === 'see') return this.look(helper, params.window);
    if (await this.personHere(helper)) throw new ComputerError('person_active', 'Someone is using the mouse or keyboard there right now, so nothing was done. Wait a little, or ask them.');
    // The checks above take a moment. Home may be gone, or another person's yes may have ended.
    alive();
    const before = params.do === 'open' ? await this.openWindows(helper) : [];
    this.lastInput = Date.now();
    try { await this.act(helper, params); } finally { this.lastInput = Date.now(); }
    if (params.do === 'open') await this.bringNew(helper, before); else await pause(450);
    alive();
    return this.look(helper);
  }

  private async act(helper: Helper, params: any): Promise<void> {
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
