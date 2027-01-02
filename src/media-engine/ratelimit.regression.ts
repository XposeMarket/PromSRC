import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cancelJob, generateCharacterAnchor, isCreditError, isRateLimitError, reconcileProjectSpend, resumeJobs, withRateLimitRetry } from './engine.js';
import { createProject, loadProject, mutateProject } from './project.js';

// Out-of-credits is not a rate limit (no retry) but is detected for provider fallback.
const xaiCredits = 'xAI Grok Imagine image generation failed: {"code":"personal-team-blocked:spending-limit","error":"You have run out of credits or need a Grok subscription."}';
assert.ok(isCreditError(new Error(xaiCredits)));
assert.ok(!isRateLimitError(new Error(xaiCredits)));
assert.ok(isCreditError('OpenAI: insufficient_quota'));
assert.ok(!isCreditError(new Error('content moderation rejected')));

assert.ok(isRateLimitError(new Error('xAI Grok Imagine video generation failed: {"code":"resource-exhausted"}')));
assert.ok(isRateLimitError('Too many requests for team x'));
assert.ok(isRateLimitError(new Error('API error 429')));
assert.ok(!isRateLimitError(new Error('content moderation rejected')));

void (async () => {
let calls = 0;
const ok = await withRateLimitRetry(async () => { calls++; if (calls < 3) throw new Error('resource-exhausted'); return 'done'; }, 5, 5);
assert.equal(ok, 'done'); assert.equal(calls, 3);

let hard = 0;
await assert.rejects(withRateLimitRetry(async () => { hard++; throw new Error('nsfw'); }, 5, 5), /nsfw/);
assert.equal(hard, 1, 'non-rate-limit errors are not retried');

let capped = 0;
await assert.rejects(withRateLimitRetry(async () => { capped++; throw new Error('429'); }, 3, 5), /429/);
assert.equal(capped, 3, 'gives up after tries');
await cancellationRaces();
console.log('ratelimit and cancellation regression: PASS');
})().catch((e) => { console.error(e); process.exit(1); });

async function cancellationRaces() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cancel-media-'));
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  process.env.PROMETHEUS_DATA_DIR = process.env.PROMETHEUS_WORKSPACE_DIR = ws;
  process.env.FAL_KEY = 'offline-fixture';
  const pending = new Map<string, (r: Response) => void>();
  const posts: string[] = [], cancels: string[] = [], downloads: string[] = [];
  const defer = (key: string) => new Promise<Response>(resolve => pending.set(key, resolve));
  const until = async (ready: () => boolean) => {
    const deadline = Date.now() + 20000;
    while (!ready() && Date.now() < deadline) await delay(20);
    assert.ok(ready(), `Expected transition; posts=${posts}, cancels=${cancels}, pending=${[...pending.keys()]}`);
  };
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    if (init?.method === 'PUT') { cancels.push(u.pathname.split('/').at(-2)!); return Response.json({}); }
    if (init?.method === 'POST') {
      const id = JSON.parse(String(init.body)).prompt;
      posts.push(id);
      if (id === 'backoff') return Response.json({ detail: 'limited' }, { status: 429 });
      if (id === 'late' || id === 'failed') return defer(id);
      return Response.json({ request_id: id });
    }
    if (u.hostname === 'output.test') {
      downloads.push(u.pathname);
      if (u.pathname === '/download') return defer('bytes');
      return new Response('fixture');
    }
    if (u.pathname.endsWith('/status')) return Response.json({ status: 'COMPLETED' });
    if (u.pathname.endsWith('/poll')) return defer('result');
    return Response.json({ image: `https://output.test/${u.pathname.split('/').at(-1)}`, cost_usd: 0.07 });
  };
  try {
    const { id } = await createProject(ws, { title: 'Cancel fixture' });
    const load = () => loadProject(ws, id);
    const modelId = 'fal/flux-pro-ultra';
    await mutateProject(ws, id, 'fixture', p => {
      p.characters.push({ id: 'c', name: 'Fixture', anchors: [], refs: [] });
      p.shots.push({ id: 's', title: 'Fixture', prompt: '', status: 'generating', durationSec: 5, characterIds: [], takes: [] });
      for (const jobId of ['a', 'b']) p.jobs.push({ id: jobId, target: { shotId: 's' }, modelId, state: 'queued', input: {}, count: 1, estimateUsd: 1, takeIds: [], createdAt: 1, updatedAt: 1 });
    });
    const stop = (jobId: string) => cancelJob(ws, id, jobId);
    assert.deepEqual(await Promise.all([stop('a'), stop('a')]), [true, false]);
    assert.equal(load().shots[0].status, 'generating');
    await stop('b'); assert.equal(load().shots[0].status, 'draft');
    const start = async (prompt: string) => (await generateCharacterAnchor(ws, id, { characterId: 'c', modelId, prompt, approved: true })).jobs[0].id;
    await mutateProject(ws, id, 'fixture', p => {
      p.jobs.push({ ...p.jobs[0], id: 'resume', target: { characterId: 'c' }, state: 'queued', requestId: 'resume' });
    });
    assert.equal(resumeJobs(ws), 1);
    const backoff = await start('backoff');
    await until(() => posts.includes('backoff')); await stop(backoff);
    for (const key of ['late', 'failed']) {
      const jobId = await start(key); await until(() => pending.has(key)); await stop(jobId);
      pending.get(key)!(key === 'late' ? Response.json({ request_id: key }) : new Response('rejected', { status: 400 }));
    }
    await until(() => cancels.includes('late'));
    const poll = await start('poll'), download = await start('download'), done = await start('normal');
    await until(() => pending.has('result') && pending.has('bytes'));
    await stop(poll); await stop(download);
    pending.get('result')!(Response.json({ image: 'https://output.test/poll', billing: { cost_usd: 0.11 } }));
    pending.get('bytes')!(new Response('canceled'));
    await until(() => load().jobs.some(j => j.id === done && j.state === 'done') && load().budget.spentUsd === 0.32);
    assert.equal(await stop(done), false);
    const p = await reconcileProjectSpend(ws, id);
    assert.equal(p.jobs.filter(j => j.state === 'canceled').length, 7);
    assert.equal(p.jobs.find(j => j.id === backoff)?.actualUsd, undefined);
    assert.equal(posts.filter(s => s === 'backoff').length, 1, 'no paid retry');
    assert.deepEqual(cancels.sort(), ['download', 'late', 'poll']);
    assert.deepEqual(downloads.sort(), ['/download', '/normal', '/resume']);
    assert.equal(p.jobs.find(j => j.id === 'resume')?.state, 'done');
    assert.equal(posts.includes('resume'), false, 'resume polls without a second paid submission');
    assert.equal(p.assets.length, 2); assert.equal(p.characters[0].candidates?.length, 2);
    assert.equal(p.budget.spentUsd, 0.32, 'two canceled charges plus two published results, counted once');
  } finally {
    globalThis.fetch = realFetch;
    for (const key of ['PROMETHEUS_DATA_DIR', 'PROMETHEUS_WORKSPACE_DIR', 'FAL_KEY']) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    fs.rmSync(ws, { recursive: true, force: true });
  }
}
