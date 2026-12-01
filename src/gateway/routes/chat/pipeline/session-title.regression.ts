import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-chat-title-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;
  try {
    // Use the same CJS module instances as the pipeline, after pointing storage at the fixture.
    const api: typeof import('../../../session') = require('../../../session');
    const { maybeAutoNameChatSession: name }: typeof import('./session-title') = require('./session-title');
    const { OllamaClient }: typeof import('../../../../agents/ollama-client') = require('../../../../agents/ollama-client');
    let release!: (result: string) => void;
    let calls = 0;
    OllamaClient.prototype.generate = async () => {
      calls++;
      return new Promise<string>(resolve => { release = resolve; });
    };
    const id = 'slow-title';
    const seed = (key: string) => {
      const s = api.getSession(key);
      s.history.push({ role: 'user', content: 'Can we fix a few things about the sidebar?', timestamp: Date.now() });
      s.title = api.getSessionTitleFromHistory(s.history);
      api.flushSession(key);
      return s.title;
    };
    const fallback = seed(id);
    const pending = name(id);
    await new Promise(resolve => setTimeout(resolve, 3200));
    assert.equal(api.getSession(id).title, fallback, 'fallback visible while the model runs');
    release('[Title:Sidebar Navigation Repairs]');
    assert.equal(await pending, 'Sidebar Navigation Repairs', 'a valid title past three seconds must not be discarded');
    const saved = JSON.parse(fs.readFileSync(path.join(root, '.prometheus', 'sessions', id + '.json'), 'utf8'));
    assert.equal(saved.title, 'Sidebar Navigation Repairs');
    assert.equal(saved.autoTitleLocked, true);
    assert.equal(await name(id), null);
    assert.equal(calls, 1, 'no generation for a locked session');

    seed('rename-race');
    const rename = name('rename-race');
    api.renameSession('rename-race', 'My own title');
    release('A Late Model Title');
    assert.equal(await rename, null);
    assert.equal(api.getSession('rename-race').title, 'My own title');

    seed('delete-race');
    const deleted = name('delete-race');
    assert.ok(api.deleteSession('delete-race'));
    release('A Deleted Chat');
    assert.equal(await deleted, null);
    assert.equal(await name('delete-race'), null);
    assert.equal(api.sessionExists('delete-race'), false);
    assert.equal(api.getLoadedSession('delete-race'), undefined);

    // Simulate an adapter ignoring cancellation, without waiting 90 seconds in CI.
    const timedFallback = seed('expired');
    let signal: AbortSignal | undefined;
    let expire!: () => void;
    OllamaClient.prototype.generate = async (_prompt, _role, options) => {
      signal = options?.abortSignal;
      return new Promise<string>(resolve => { release = resolve; });
    };
    const { mock } = require('node:test') as typeof import('node:test');
    const originalTimeout = global.setTimeout;
    const clock = mock.method(global, 'setTimeout', (callback: () => void, delay: number) => {
      assert.equal(delay, 90_000);
      expire = callback;
      return originalTimeout(() => {}, delay);
    });
    const expired = name('expired');
    clock.mock.restore();
    expire();
    assert.equal(await expired, null);
    assert.equal(signal?.aborted, true);
    release('Must not be stored');
    await Promise.resolve();
    assert.equal(api.getSession('expired').title, timedFallback);
    assert.notEqual(api.getSession('expired').autoTitleLocked, true);

    const failed = seed('failed-call');
    OllamaClient.prototype.generate = async () => { throw new Error('fixture provider unavailable'); };
    assert.equal(await name('failed-call'), null);
    assert.equal(api.getSession('failed-call').title, failed);
    assert.notEqual(api.getSession('failed-call').autoTitleLocked, true);
    console.log('PASS: delayed title persisted; rename, deletion, lock and failed-call fallbacks preserved');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
