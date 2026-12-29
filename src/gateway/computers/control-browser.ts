/**
 * A browser window on this computer that belongs to one session of one chat: an
 * empty profile that is deleted afterwards, never the person's own. It is driven
 * through a private pipe, so no port is opened that another program could use.
 */
import crypto from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseKeys, type Look } from './control-input';
import { jobEnv } from './processes';
import { ComputerError } from './protocol';

export type Page = Look & { url: string; title: string; text: string; items: Array<{ ref: number; kind: string; name: string; value?: string; x: number; y: number }>; problems: string[]; result?: string; browser: string };

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** An installed browser of the Chromium family. Newest first where several versions are kept. */
export function findBrowser(): { file: string; name: string } | null {
  const home = os.homedir();
  const inside = (dir: string, match: RegExp, rest: string[]): string[] => {
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter((name) => match.test(name)).sort((a, b) => Number(/\d+/.exec(b)?.[0]) - Number(/\d+/.exec(a)?.[0])); } catch { /* not there */ }
    return names.flatMap((name) => rest.map((tail) => path.join(dir, name, tail)));
  };
  const mac = (app: string): string[] => ['/Applications', path.join(home, 'Applications')].map((dir) => path.join(dir, `${app}.app`, 'Contents', 'MacOS', app));
  const win = (tail: string): string[] => [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean).map((dir) => path.join(dir!, tail));
  const testing = ['chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'];
  const places: Array<[string, string[]]> = process.platform === 'win32' ? [
    ['Google Chrome', win('Google\\Chrome\\Application\\chrome.exe')], ['Microsoft Edge', win('Microsoft\\Edge\\Application\\msedge.exe')], ['Brave', win('BraveSoftware\\Brave-Browser\\Application\\brave.exe')],
  ] : process.platform === 'darwin' ? [
    ['Google Chrome', mac('Google Chrome')], ['Microsoft Edge', mac('Microsoft Edge')], ['Brave', mac('Brave Browser')], ['Chromium', mac('Chromium')],
    ['Chromium for testing', inside(path.join(home, 'Library/Caches/ms-playwright'), /^chromium-\d+$/, testing)],
  ] : [
    ['Google Chrome', ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']], ['Microsoft Edge', ['/usr/bin/microsoft-edge']], ['Chromium', ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium']],
    ['Chromium for testing', inside(path.join(home, '.cache/ms-playwright'), /^chromium-\d+$/, ['chrome-linux64/chrome', 'chrome-linux/chrome'])],
  ];
  for (const [name, files] of places) for (const file of files) if (fs.existsSync(file)) return { file, name };
  return null;
}

/** What can be used on the page, numbered. A password is never read out. */
const LIST = `(() => {
  const wanted = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=menuitem],[role=option],[contenteditable=""],[contenteditable=true],[onclick],canvas';
  const seen = [], items = [];
  for (const el of document.querySelectorAll(wanted)) {
    const box = el.getBoundingClientRect(), style = getComputedStyle(el);
    if (box.width < 2 || box.height < 2 || style.visibility === 'hidden' || style.display === 'none' || el.disabled) continue;
    const name = (el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.placeholder || el.innerText || el.title || el.alt || el.name || '').trim().replace(/\\s+/g, ' ').slice(0, 100);
    const secret = el.type === 'password';
    seen.push(el);
    items.push({ ref: seen.length, kind: el.getAttribute('role') || (el.tagName === 'INPUT' ? 'input ' + (el.type || 'text') : el.tagName.toLowerCase()), name,
      value: secret ? undefined : (el.type === 'checkbox' || el.type === 'radio' ? (el.checked ? 'on' : 'off') : typeof el.value === 'string' && el.tagName !== 'BUTTON' ? el.value.slice(0, 100) : undefined),
      x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) });
    if (items.length >= 150) break;
  }
  Object.defineProperty(window, '__promItems', { value: seen, configurable: true, enumerable: false });
  return { url: location.href, title: document.title.slice(0, 200), text: (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 6000), items };
})()`;

/** Where typing would go: "password", "unknown" inside a frame of another site, or anything else. */
const FOCUS = `(() => {
  let el = document.activeElement;
  for (;;) {
    if (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    else if (el?.tagName === 'IFRAME' || el?.tagName === 'FRAME') { let inner; try { inner = el.contentDocument; } catch { /* another site */ } if (!inner) return 'unknown'; el = inner.activeElement; }
    else return el?.type === 'password' ? 'password' : 'other';
  }
})()`;
const HAS_PASSWORD = `(function look(doc) { return !!doc.querySelector('input[type=password]') || [...doc.querySelectorAll('*')].some((el) => { if (el.shadowRoot && look(el.shadowRoot)) return true; if (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME') return false; try { return el.contentDocument ? look(el.contentDocument) : false; } catch { return false; } }); })(document)`;
/** Finds where the cursor is and puts the text there in one step, so the page cannot move the cursor in between. */
const INSERT = `((text, replace) => {
  let el = document.activeElement;
  for (;;) {
    if (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    else if (el?.tagName === 'IFRAME' || el?.tagName === 'FRAME') { let inner; try { inner = el.contentDocument; } catch { /* another site */ } if (!inner) return 'unknown'; el = inner.activeElement; }
    else break;
  }
  if (!el) return 'none';
  if (el.type === 'password') return 'password';
  if (replace) { if (el.select) el.select(); else el.ownerDocument.execCommand('selectAll'); }
  // The page may have answered to that.
  if (el.getRootNode().activeElement !== el) return 'moved';
  if (el.type === 'password') return 'password';
  const done = el.ownerDocument.execCommand(text ? 'insertText' : 'delete', false, text);
  if (el.type === 'password') { el.value = ''; return 'password'; }
  if (!done) return 'none';
  Object.defineProperty(window, '__promField', { value: el, configurable: true, enumerable: false });
  return 'done';
})`;
/** Whether the cursor is still in the field the text went into. Many pages move it on by themselves after typing. */
const STAYED = `(() => { let el = document.activeElement; for (;;) { if (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; else if (el?.tagName === 'IFRAME' || el?.tagName === 'FRAME') { try { el = el.contentDocument.activeElement; } catch { return false; } } else return !!el && el === window.__promField && el.type !== 'password'; } })()`;

const KEYS: Record<string, [string, number, string?]> = {
  enter: ['Enter', 13, '\r'], tab: ['Tab', 9], escape: ['Escape', 27], backspace: ['Backspace', 8], delete: ['Delete', 46], space: [' ', 32, ' '], up: ['ArrowUp', 38], down: ['ArrowDown', 40], left: ['ArrowLeft', 37], right: ['ArrowRight', 39],
  home: ['Home', 36], end: ['End', 35], pageup: ['PageUp', 33], pagedown: ['PageDown', 34], shift: ['Shift', 16], ctrl: ['Control', 17], alt: ['Alt', 18],
};

export class Browser {
  private child: ChildProcess | null = null;
  private name = '';
  private hidden = false;
  private seq = 0;
  private open = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private page = '';
  private target = '';
  private opened = '';
  private loaded: (() => void) | null = null;
  private problems: string[] = [];
  private size = { width: 1280, height: 800 };
  private closed = false;
  private readonly profile: string;
  private ending: Promise<void> | null = null;
  /** Every browser told to stop, also one replaced by another. */
  private readonly exits: Promise<unknown>[] = [];

  constructor(dir: string) { this.profile = path.join(dir, `browser-${crypto.randomUUID()}`); }

  /** Profiles left by a program that ended abruptly. */
  static clean(dir: string): void {
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter((name) => /^browser-[a-f0-9-]{36}$/.test(name)); } catch { return; }
    for (const name of names) void fs.promises.rm(path.join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => { /* next time */ });
  }

  /** For good. A new session gets a new browser. Resolves when the program is gone and its profile deleted, or after a few seconds. */
  close(): Promise<void> {
    this.closed = true;
    this.stop();
    return this.ending ||= (async () => {
      await Promise.race([Promise.all(this.exits), pause(4_000)]);
      await fs.promises.rm(this.profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => { /* removed at the next start */ });
    })();
  }

  private stop(): void {
    const { child } = this;
    this.child = null;
    this.page = '';
    for (const waiting of this.open.values()) waiting.reject(new ComputerError('failed', 'The browser was closed.'));
    this.open.clear();
    if (!child) return;
    if (child.exitCode === null && child.signalCode === null) this.exits.push(new Promise((resolve) => child.once('exit', resolve)));
    // The pipe closing ends it by itself. This is for one that does not listen.
    (child.stdio[3] as NodeJS.WritableStream | null)?.end();
    setTimeout(() => child.kill('SIGKILL'), 2_000).unref();
    child.kill();
  }

  private async start(hidden: boolean, still: () => void): Promise<void> {
    const found = findBrowser();
    if (!found) throw new ComputerError('no_browser', 'No Chrome, Edge, Brave or Chromium was found there. Install one, or use the screen actions with the browser it has.');
    await fs.promises.mkdir(this.profile, { recursive: true, mode: 0o700 });
    // One started after the end would stay behind.
    still();
    // A window on Linux needs to know which screen. Without one it opens hidden.
    const seat = Object.fromEntries(['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XAUTHORITY'].flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])));
    if (process.platform === 'linux' && !seat.DISPLAY && !seat.WAYLAND_DISPLAY) hidden = true;
    const child = spawn(found.file, [
      '--remote-debugging-pipe', `--user-data-dir=${this.profile}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-features=Translate,PasswordManagerOnboarding', '--password-store=basic', '--use-mock-keychain',
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--autoplay-policy=no-user-gesture-required', '--force_high_performance_gpu', '--window-size=1300,940', ...(hidden ? ['--headless=new'] : []), 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: false, env: { ...jobEnv(), ...seat } });
    this.child = child;
    this.name = found.name;
    this.hidden = hidden;
    const input = child.stdio[4] as NodeJS.ReadableStream;
    let rest = Buffer.alloc(0);
    input.on('data', (chunk: Buffer) => {
      rest = Buffer.concat([rest, chunk]);
      for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
        const text = rest.subarray(0, end).toString('utf8');
        rest = rest.subarray(end + 1);
        try { this.heard(JSON.parse(text)); } catch { /* not for us */ }
      }
    });
    for (const stream of [child.stdio[3], input] as NodeJS.EventEmitter[]) stream.on('error', () => { /* reported by exit */ });
    const gone = (): void => { if (this.child === child) this.stop(); };
    child.on('exit', gone);
    child.on('error', gone);
    await this.send('Target.setDiscoverTargets', { discover: true }, '');
    await this.send('Browser.setDownloadBehavior', { behavior: 'deny' }, '').catch(() => { /* older browsers */ });
    const { targetInfos } = await this.send('Target.getTargets', {}, '');
    const first = targetInfos.find((item: any) => item.type === 'page');
    await this.attach(first ? first.targetId : (await this.send('Target.createTarget', { url: 'about:blank' }, '')).targetId);
  }

  private send(method: string, params: object = {}, sessionId = this.page): Promise<any> {
    const { child } = this;
    if (!child) return Promise.reject(new ComputerError('failed', 'The browser is not open. Use browser_open first.'));
    const id = (this.seq += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.open.delete(id); reject(new ComputerError('failed', 'The page did not answer in time. It may be busy or frozen.')); }, 40_000);
      const over = <T>(act: (value: T) => void) => (value: T): void => { clearTimeout(timer); act(value); };
      this.open.set(id, { resolve: over(resolve), reject: over(reject) });
      (child.stdio[3] as NodeJS.WritableStream).write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  private problem(text: string): void { this.problems.push(text.replace(/\s+/g, ' ').slice(0, 300)); if (this.problems.length > 40) this.problems.shift(); }

  private heard(message: any): void {
    if (message.id) {
      const waiting = this.open.get(message.id);
      this.open.delete(message.id);
      if (message.error) waiting?.reject(new ComputerError('failed', String(message.error.message).slice(0, 300))); else waiting?.resolve(message.result);
      return;
    }
    const { method, params } = message;
    if (method === 'Target.targetCreated' && params.targetInfo.type === 'page' && params.targetInfo.openerId === this.target) this.opened = params.targetInfo.targetId;
    if (method === 'Target.targetDestroyed' && params.targetId === this.target) this.page = '';
    if (message.sessionId !== this.page) return;
    if (method === 'Page.loadEventFired') this.loaded?.();
    else if (method === 'Runtime.exceptionThrown') this.problem(`Error: ${params.exceptionDetails.exception?.description || params.exceptionDetails.text}`);
    else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') this.problem(`Console: ${params.args.map((item: any) => item.value ?? item.description ?? '').join(' ')}`);
    else if (method === 'Log.entryAdded' && params.entry.level === 'error') this.problem(`${params.entry.text}${params.entry.url ? ` (${params.entry.url})` : ''}`);
    else if (method === 'Page.javascriptDialogOpening') {
      this.problem(`The page asked: "${params.message}". It was closed without a yes.`);
      void this.send('Page.handleJavaScriptDialog', { accept: params.type === 'alert' || params.type === 'beforeunload' }).catch(() => { /* already gone */ });
    }
  }

  private async attach(targetId: string): Promise<void> {
    this.page = (await this.send('Target.attachToTarget', { targetId, flatten: true }, '')).sessionId;
    this.target = targetId;
    this.opened = '';
    await Promise.all(['Page.enable', 'Runtime.enable', 'Log.enable'].map((method) => this.send(method)));
    await this.resize();
    await this.send('Page.bringToFront').catch(() => { /* hidden */ });
  }

  /** One picture dot is one page dot, so what the model points at is what gets clicked. */
  private resize(): Promise<unknown> { return this.send('Emulation.setDeviceMetricsOverride', { ...this.size, deviceScaleFactor: 1, mobile: false }); }

  private async evaluate(expression: string): Promise<any> {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true, timeout: 30_000 });
    if (exceptionDetails) throw new ComputerError('failed', `The page reported: ${String(exceptionDetails.exception?.description || exceptionDetails.text).slice(0, 600)}`);
    return result.value;
  }

  private async go(address: unknown, still: () => void): Promise<void> {
    let url: URL;
    try { url = new URL(String(address)); } catch { throw new ComputerError('bad_request', 'Give a full web address, for example http://localhost:5173.'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ComputerError('bad_request', 'Only http and https addresses can be opened.');
    this.problems = [];
    still();
    const done = new Promise<void>((resolve) => { this.loaded = resolve; });
    const { errorText } = await this.send('Page.navigate', { url: url.href });
    if (errorText) throw new ComputerError('failed', `The page could not be opened: ${errorText}`);
    await Promise.race([done, pause(20_000)]);
    this.loaded = null;
  }

  private async point(params: any): Promise<{ x: number; y: number }> {
    if (params.ref === undefined) {
      if (!Number.isFinite(params.x) || !Number.isFinite(params.y)) throw new ComputerError('bad_request', 'Give a ref from the last look, or x and y.');
      return { x: Math.round(params.x), y: Math.round(params.y) };
    }
    const at = await this.evaluate(`(() => { const el = window.__promItems?.[${Number(params.ref) - 1}]; if (!el?.isConnected) return null; el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); const box = el.getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) }; })()`);
    if (!at) throw new ComputerError('stale', 'The page changed, so that ref is not there any more. Look again.');
    return at;
  }

  private async click(params: any, still: () => void): Promise<void> {
    const at = await this.point(params);
    const button = params.button === 'right' ? 'right' : 'left';
    still();
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    for (let count = 1; count <= (params.double === true ? 2 : 1); count += 1) for (const type of ['mousePressed', 'mouseReleased']) if (type === 'mouseReleased' || (still(), true)) await this.send('Input.dispatchMouseEvent', { type, ...at, button, buttons: 1, clickCount: count });
  }

  /** Prom never fills in a password. The owner signs in, in that window. */
  private async notSecret(): Promise<void> {
    const focus = await this.evaluate(FOCUS);
    if (focus === 'password') throw new ComputerError('password_field', 'That is a password field. The owner signs in themselves, in that browser window on that computer.');
    if (focus === 'unknown') throw new ComputerError('password_field', 'The cursor is inside a part of the page that belongs to another site, and it could be a password field. The owner has to fill that in there.');
  }

  private async key(text: unknown, still: () => void, holdMs = 0): Promise<void> {
    const { key, modifiers } = parseKeys(text);
    const single = key.length === 1;
    if (!single && !KEYS[key] && !/^f([1-9]|1[0-2])$/.test(key)) throw new ComputerError('bad_request', `The key "${key}" is not known.`);
    const [name, keyCode, typed] = KEYS[key] || (single ? [modifiers.includes('shift') ? key.toUpperCase() : key, key.toUpperCase().charCodeAt(0), modifiers.some((item) => item !== 'shift') ? undefined : modifiers.includes('shift') ? key.toUpperCase() : key] : [key.toUpperCase(), 111 + Number(key.slice(1))]);
    const bits = modifiers.reduce((sum, item) => sum + { alt: 1, ctrl: 2, cmd: 4, shift: 8 }[item], 0);
    const code = single ? (/[a-z]/.test(key) ? `Key${key.toUpperCase()}` : /\d/.test(key) ? `Digit${key}` : '') : key === 'space' ? 'Space' : key === 'shift' ? 'ShiftLeft' : key === 'ctrl' ? 'ControlLeft' : key === 'alt' ? 'AltLeft' : name;
    const event = { key: name, code, windowsVirtualKeyCode: keyCode, modifiers: bits };
    if (typed && typed !== '\r') await this.notSecret();
    still();
    await this.send('Input.dispatchKeyEvent', { type: typed ? 'keyDown' : 'rawKeyDown', ...event, ...(typed ? { text: typed } : {}) });
    if (holdMs > 0) await pause(Math.min(10_000, holdMs));
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }

  private async look(result?: string): Promise<Page> {
    const [page, shot] = [await this.evaluate(LIST), await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 })];
    return { image: shot.data, mime: 'image/jpeg', bounds: { left: 0, top: 0, ...this.size }, ...page, problems: this.problems.splice(0), result, browser: `${this.name}${this.hidden ? ', hidden' : ''}` };
  }

  /** `still` throws once the session is over. It is asked before anything that changes the page. */
  async perform(params: any, still: () => void): Promise<Page | object> {
    if (params.do === 'close') { this.stop(); return {}; }
    const hidden = params.do === 'open' && typeof params.hidden === 'boolean' ? params.hidden : this.hidden;
    if (this.child && hidden !== this.hidden) { this.stop(); await pause(1_500); still(); }
    if (params.do === 'open') {
      const edge = (value: unknown, most: number, usual: number): number => (Number.isFinite(value) ? Math.max(200, Math.min(most, Math.round(value as number))) : usual);
      this.size = { width: edge(params.width, 3840, 1280), height: edge(params.height, 2160, 800) };
      if (!this.child) await this.start(hidden, still); else if (!this.page) await this.attach((await this.send('Target.createTarget', { url: 'about:blank' }, '')).targetId); else await this.resize();
      await this.go(params.url, still);
      await pause(600);
      return this.look();
    }
    if (!this.child || !this.page) throw new ComputerError('not_open', 'No page is open there. Use browser_open first.');
    if (params.do === 'see') return this.look();
    let result: string | undefined;
    if (params.do === 'click') await this.click(params, still);
    else if (params.do === 'type') {
      const text = String(params.text ?? '');
      if (text.length > 20_000) throw new ComputerError('bad_request', 'That is too much text for one go.');
      if (params.ref !== undefined || params.x !== undefined) await this.click(params, still);
      await this.notSecret();
      still();
      const put: string = text || params.replace === true ? await this.evaluate(`${INSERT}(${JSON.stringify(text)}, ${params.replace === true})`) : 'done';
      if (put === 'password' || put === 'unknown') throw new ComputerError('password_field', 'The page put the cursor in a password field, so nothing was typed. The owner signs in themselves, in that browser window on that computer.');
      if (put === 'moved') throw new ComputerError('stale', 'The page moved the cursor to another field, so nothing was typed. Look again.');
      if (put !== 'done') throw new ComputerError('no_field', 'Nothing that takes text is selected. Click a field first, or press single keys with browser_key.');
      if (params.submit === true) {
        if ((text || params.replace === true) && !await this.evaluate(STAYED)) throw new ComputerError('stale', 'The text was typed, but then the page moved the cursor somewhere else, so Enter was not pressed. Look again.');
        await this.key('enter', still);
      }
    } else if (params.do === 'key') await this.key(params.keys, still, Number(params.hold_ms) || 0);
    else if (params.do === 'scroll') await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Number.isFinite(params.x) ? params.x : this.size.width / 2, y: Number.isFinite(params.y) ? params.y : this.size.height / 2, deltaX: 0, deltaY: (Number(params.amount) || 3) * 100 });
    else if (params.do === 'run') {
      if (await this.evaluate(HAS_PASSWORD)) throw new ComputerError('password_field', 'This page has a password field, so no script is run on it. Use browser_click and browser_type.');
      still();
      const value = await this.evaluate(String(params.script || ''));
      if (await this.evaluate(HAS_PASSWORD)) throw new ComputerError('password_field', 'The page has a password field now, so the answer of the script is not given.');
      result = (typeof value === 'string' ? value : JSON.stringify(value) ?? 'undefined').slice(0, 20_000);
    } else throw new ComputerError('bad_request', 'That browser action does not exist.');
    await pause(500);
    // A link that opened its own tab is where the person would look next.
    still();
    if (this.opened) { await this.attach(this.opened); await pause(1_000); }
    if (!this.page) throw new ComputerError('not_open', 'That page was closed.');
    return this.look(result);
  }
}
