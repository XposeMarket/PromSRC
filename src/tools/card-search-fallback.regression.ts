// Regression: news / image / video cards fall back past a failing Brave key
// (out of credits, rejected, rate limited, missing) to the user's other search
// providers instead of failing the whole card. Pure: every provider is stubbed.
import assert from 'node:assert/strict';
import {
  __setCardSearchDepsForTest, buildNewsCard, buildGalleryCard, buildVideoCard,
  explainSearchFailure, relativeAge, runSearchChain, searchNewsItems,
} from './ui-cards.js';

const brave402 = async () => { throw new Error('api.search.brave.com HTTP 402'); };
const noLookup = async () => null;
const calls: string[] = [];

async function main(): Promise<void> {
// failure wording says what to fix
assert.equal(explainSearchFailure('Brave', new Error('api.search.brave.com HTTP 402')), 'Brave: out of credits or over its plan limit (HTTP 402)');
assert.equal(explainSearchFailure('Brave', new Error('api.search.brave.com HTTP 401')), 'Brave: API key was rejected (HTTP 401)');
assert.equal(explainSearchFailure('Tavily', new Error('api.tavily.com HTTP 429')), 'Tavily: rate limited (HTTP 429)');
assert.equal(explainSearchFailure('Tavily', new Error('api.tavily.com HTTP 500')), 'Tavily: api.tavily.com HTTP 500');
assert.equal(explainSearchFailure('Web search', Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), 'Web search: timed out');

// relative ages
const now = Date.parse('2026-11-28T15:00:00Z');
assert.equal(relativeAge('2026-11-28T14:30:00Z', now), '30 minutes ago');
assert.equal(relativeAge('2026-11-28T12:00:00Z', now), '3 hours ago');
assert.equal(relativeAge('2026-11-25T15:00:00Z', now), '3 days ago');
assert.equal(relativeAge('2 hours ago', now), '2 hours ago', 'unparseable stays as-is');
assert.equal(relativeAge('', now), '');

// chain: unconfigured steps are skipped; empty results fall through; first hit wins
{
  const hit = await runSearchChain('X', [
    { provider: 'A', run: async () => null },
    { provider: 'B', run: async () => [] },
    { provider: 'C', run: async () => ['c1'] },
  ]);
  assert.deepEqual(hit, { items: ['c1'], provider: 'C' });
  await assert.rejects(runSearchChain('News', [{ provider: 'A', run: async () => null }]), /News needs a search provider: add a Brave or Tavily key in Settings > Search/);
  await assert.rejects(runSearchChain('News', [
    { provider: 'Brave', run: brave402 },
    { provider: 'Tavily', run: async () => [] },
  ]), /Brave: out of credits or over its plan limit \(HTTP 402\); Tavily: no results/);
}

// news: Brave 402 -> Tavily news topic, publisher from URL, relative age, non-http rows dropped
__setCardSearchDepsForTest({
  brave: async (kind) => { calls.push(`brave:${kind}`); return brave402(); },
  tavily: async (body) => {
    calls.push(`tavily:${body.topic || ''}:${body.include_images ? 'img' : ''}`);
    return {
      results: [
        { url: 'https://www.reuters.com/tech/nvidia-1', title: 'Nvidia rises', content: 'Shares rose.', published_date: new Date(Date.now() - 2 * 3600_000).toISOString() },
        { url: 'javascript:alert(1)', title: 'bad row', content: '' },
      ],
      images: [{ url: 'https://img.example.com/a.jpg', description: 'A chip' }, 'https://img.example.com/b.jpg', 'ftp://nope/c.jpg'],
    };
  },
  web: async (query) => { calls.push(`web:${query}`); return []; },
});
{
  const news = await buildNewsCard({ query: 'Nvidia stock' }, noLookup);
  assert.equal(news.success, true, news.error);
  const items = news.extra!.richArtifacts[0].items;
  assert.equal(items.length, 1);
  assert.equal(items[0].publisher, 'reuters.com');
  assert.equal(items[0].age, '2 hours ago');
  assert.ok(calls.includes('brave:news') && calls.includes('tavily:news:'), `brave then tavily news: ${calls}`);
  assert.ok(!calls.some((c) => c.startsWith('web:')), 'web search not needed once Tavily answered');

  // images: Brave 402 -> Tavily images, strings and objects both accepted, non-http dropped
  const gallery = await buildGalleryCard({ query: 'gpu' });
  assert.equal(gallery.success, true, gallery.error);
  const pics = gallery.extra!.richArtifacts[0].items;
  assert.deepEqual(pics.map((p: any) => p.url), ['https://img.example.com/a.jpg', 'https://img.example.com/b.jpg']);
  assert.equal(pics[0].title, 'A chip');
}

// no Brave, no Tavily key -> regular web search; video maps YouTube rows to watch URLs + thumbnails, deduped
calls.length = 0;
__setCardSearchDepsForTest({
  brave: async () => null,
  tavily: async () => null,
  web: async (query) => {
    calls.push(`web:${query}`);
    if (query.includes('site:youtube.com')) return [
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3', title: 'Clip - YouTube', publisher: 'Some Channel' },
      { url: 'https://youtu.be/dQw4w9WgXcQ', title: 'Same clip' },
      { url: 'https://www.youtube.com/shorts/abcdefghijk', title: 'A short' },
      { url: 'https://example.com/not-video', title: 'Not a video' },
    ];
    return [{ url: 'https://apnews.com/article/x', title: 'AP story', snippet: 'Text', publishedAt: 'Fri, 27 Nov 2026 04:07:00 GMT' }];
  },
});
{
  const news = await searchNewsItems('fed rates', 5);
  assert.equal(news.provider, 'Web search');
  assert.equal(news.items[0].publisher, 'apnews.com');
  assert.match(news.items[0].age, /ago$/);
  assert.ok(calls.includes('web:fed rates latest news'));

  const video = await buildVideoCard({ query: 'e36 starlight headliner' });
  assert.equal(video.success, true, video.error);
  const vids = video.extra!.richArtifacts[0].items;
  assert.deepEqual(vids.map((v: any) => v.url), ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=abcdefghijk']);
  assert.equal(vids[0].title, 'Clip');
  assert.equal(vids[0].thumbnail, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  assert.equal(vids[0].creator, 'Some Channel');

  // images have no web-search fallback: the error names the real problem
  const gallery = await buildGalleryCard({ query: 'gpu' });
  assert.equal(gallery.success, false);
  assert.match(gallery.error!, /Image search needs a search provider/);
}

// every provider failing -> one error listing each reason
__setCardSearchDepsForTest({
  brave: brave402,
  tavily: async () => { throw new Error('api.tavily.com HTTP 401'); },
  web: async () => { throw new Error('all search providers failed'); },
});
{
  const news = await buildNewsCard({ query: 'x' }, noLookup);
  assert.equal(news.success, false);
  assert.equal(news.error, 'News search failed: Brave: out of credits or over its plan limit (HTTP 402); Tavily: API key was rejected (HTTP 401); Web search: all search providers failed');
}

// model-supplied items never touch search
calls.length = 0;
__setCardSearchDepsForTest({ brave: async () => { calls.push('brave'); return []; }, tavily: async () => { calls.push('tavily'); return null; }, web: async () => { calls.push('web'); return []; } });
{
  const news = await buildNewsCard({ items: [{ url: 'https://example.com/a', title: 'Given', imageUrl: 'https://example.com/a.jpg' }] }, noLookup);
  assert.equal(news.success, true);
  assert.deepEqual(calls, []);
}

__setCardSearchDepsForTest(null);
console.log('PASS card search fallback: Brave 402/401/429 explained, Tavily news/images, web-search news/YouTube, unconfigured message, items[] skip search');
}

main().catch((error) => { console.error(error); process.exit(1); });
