import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-poll-'));
process.env.PROMETHEUS_DATA_DIR = root;
process.env.PROMETHEUS_WORKSPACE_DIR = root;

async function main() {
  const { TelegramPollRetry, telegramApiError } = require('./telegram-poll-retry') as typeof import('./telegram-poll-retry');
  const lines: string[] = [];
  const log = { log: (line: string) => { lines.push(line); }, error: (line: string) => { lines.push(line); } } as any;
  const conflict = telegramApiError('getUpdates failed: ', { error_code: 409, description: 'Conflict: terminated by other getUpdates request' });

  // One hour of a second poller: waits grow, and the log stays readable (it had ~480 lines an hour).
  const retry = new TelegramPollRetry(log);
  let now = 1_000_000;
  const waits: number[] = [];
  for (const end = now + 3_600_000; now < end;) { const wait = retry.failed(conflict, now); waits.push(wait); now += wait; }
  assert.deepEqual(waits.slice(0, 5), [2000, 4000, 8000, 16000, 30000]);
  assert.equal(Math.max(...waits), 30000);
  assert.ok(lines.length >= 2 && lines.length <= 7, `${lines.length} log lines`);
  assert.equal(retry.problem?.kind, 'conflict');
  assert.equal(retry.problem?.since, 1_000_000, 'keeps when it began');
  retry.succeeded(now);
  assert.equal(retry.problem, null);
  assert.match(lines.at(-1)!, /works again/);
  assert.equal(retry.failed(conflict, now), 2000, 'starts over after a success');

  // Telegram's own waiting time is honoured (it was retried after 2s when told 5s).
  const limited = telegramApiError('', { error_code: 429, description: 'Too Many Requests: retry after 90', parameters: { retry_after: 90 } });
  assert.equal(new TelegramPollRetry(log).failed(limited), 90_000);

  // The real channel, with the network replaced.
  const { TelegramChannel } = require('./telegram-channel') as typeof import('./telegram-channel');
  const make = () => {
    const bot = new TelegramChannel({ enabled: true, botToken: 'fixture', allowedUserIds: [] } as any, {} as any) as any;
    bot.delays = [];
    bot.pollDelay = async (ms: number) => { bot.delays.push(ms); };
    bot.loops = 0;
    bot.pollLoop = async () => { bot.loops += 1; };
    return bot;
  };
  const me = { id: 1, first_name: 'Bot', username: 'bot' };

  const flaky = make();
  let calls = 0;
  flaky.apiCall = async (method: string) => { if (method === 'getMe' && ++calls < 3) throw new Error('fetch failed'); return me; };
  await flaky.start();
  assert.equal(calls, 3, 'one failed request at boot is not the end');
  assert.equal(flaky.loops, 1);
  assert.equal(flaky.getStatus().pollProblem, null);

  const rejected = make();
  rejected.apiCall = async () => { throw telegramApiError('', { error_code: 401, description: 'Unauthorized' }); };
  await rejected.start();
  assert.equal(rejected.loops, 0);
  assert.deepEqual(rejected.delays, [], 'a wrong token is not retried');
  assert.equal(rejected.getStatus().pollProblem.kind, 'unauthorized');

  // stop() while start() still waits for Telegram: nothing may poll afterwards.
  const stopped = make();
  let answer!: (value: unknown) => void;
  stopped.apiCall = () => new Promise((resolve) => { answer = resolve; });
  const starting = stopped.start();
  stopped.stop();
  answer(me);
  await starting;
  assert.equal(stopped.loops, 0);
  assert.equal(stopped.getStatus().polling, false);

  const waiting = new TelegramChannel({ enabled: true, botToken: 'fixture', allowedUserIds: [] } as any, {} as any) as any;
  const delay = waiting.pollDelay(60_000);
  waiting.stop();
  await delay;
  assert.equal(waiting.cancelPollDelay, undefined);

  // A loop still waiting out a failure must not live on next to the loop of a new start.
  const restarted = new TelegramChannel({ enabled: true, botToken: 'fixture', allowedUserIds: [] } as any, {} as any) as any;
  let polls = 0;
  let release!: () => void;
  restarted.pollDelay = () => new Promise<void>((resolve) => { release = resolve; });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { polls += 1; return { json: async () => ({ ok: false, error_code: 409, description: 'Conflict' }) }; }) as any;
  try {
    const revoked = new TelegramChannel({ enabled: true, botToken: 'fixture', allowedUserIds: [] } as any, {} as any) as any;
    const conflictFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ json: async () => ({ ok: false, error_code: 401, description: 'private fixture' }) })) as any;
    revoked.polling = true;
    revoked.pollDelay = () => { throw new Error('revoked token retried'); };
    await revoked.pollLoop(revoked.pollRun);
    assert.equal(revoked.getStatus().polling, false);
    assert.equal(revoked.getStatus().pollProblem.kind, 'unauthorized');
    assert.ok(!JSON.stringify(revoked.getStatus()).includes('private fixture'));
    globalThis.fetch = conflictFetch;
    restarted.polling = true;
    const old = restarted.pollLoop(restarted.pollRun);
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(restarted.getStatus().pollProblem.kind, 'conflict');
    restarted.stop();
    restarted.polling = true;
    release();
    await old;
    assert.equal(polls, 1);
  } finally { globalThis.fetch = realFetch; }
  console.log('telegram-poll-retry regression: ok');
}

main().then(() => { fs.rmSync(root, { recursive: true, force: true }); process.exit(0); }, (error) => { console.error(error); process.exit(1); });
