import assert from 'node:assert/strict';
import { getConfig } from '../config/config';
import { executeShoppingSearchProducts, executeWebSearch } from './web';

async function main() {
  const config = getConfig();
  const original = config.getConfig;
  const fetch = globalThis.fetch;
  const timeout = AbortSignal.timeout;
  const search: Record<string, string> = { preferred_provider: 'brave', brave_api_key: 'fixture' };
  const attempts: string[] = [];
  const budgets: number[] = [];
  try {
    config.getConfig = () => ({ search }) as any;
    AbortSignal.timeout = ms => { budgets.push(ms); return timeout(ms); };
    globalThis.fetch = async url => {
      const host = new URL(String(url)).hostname;
      attempts.push(host);
      if (host === 'api.search.brave.com') return new Response('busy', { status: 429 });
      if (host === 'api.tavily.com') return Response.json({ results: [{ title: 'Blue ceramic travel mug 12 oz', url: 'https://shop.example/products/blue-ceramic-travel-mug', content: 'Blue ceramic travel mug for $19.99, in stock.' }] });
      throw new Error(`Failed to parse URL from ${url}`);
    };
    const failed = await executeWebSearch({ query: 'blue ceramic travel mug' });
    assert.match(failed.error!, /brave search failed \(Brave HTTP 429\)/);
    assert.equal(failed.data.provider, 'brave');
    assert.doesNotMatch(failed.error!, /Fallbacks/, 'engines without a key were never tried');
    search.tinyfish_api_key = 'fixture';
    const allFailed = await executeWebSearch({ query: 'blue ceramic travel mug' });
    assert.match(allFailed.error!, /^brave search failed \(Brave HTTP 429\)\. Fallbacks also failed: tinyfish \(request failed\)\.$/);
    delete search.tinyfish_api_key;
    search.searxng_url = 'http://user:hunter2@searx.example';
    const withUrl = await executeWebSearch({ query: 'blue ceramic travel mug' });
    assert.match(withUrl.error!, /Fallbacks also failed: searxng \(/);
    assert.doesNotMatch(withUrl.error!, /hunter2|searx\.example/, 'a configured URL never reaches the error');
    delete search.searxng_url;
    attempts.length = 1;
    assert.equal(failed.data.search_diagnostics.attempted.at(-1).reason, 'missing_google_api_key');
    const pinned = await executeWebSearch({ query: 'blue ceramic travel mug', provider: 'google' });
    assert.match(pinned.error!, /google search failed \(missing_google_api_key\)/);
    assert.equal(attempts.length, 1);
    search.tavily_api_key = 'fixture';
    attempts.length = budgets.length = 0;
    const fallback = await executeWebSearch({ query: 'blue ceramic travel mug' }, Date.now() + 1800);
    assert.equal(fallback.data.provider, 'tavily');
    assert.ok(budgets[0] > 0 && budgets[0] <= 900, 'reserve time for the fallback');
    assert.deepEqual(attempts, ['api.search.brave.com', 'api.tavily.com']);
    const shopping = await executeShoppingSearchProducts({ query: 'blue ceramic travel mug', include_images: false, include_metadata: false });
    assert.equal(shopping.data?.products?.length, 1, shopping.error);
    assert.equal(shopping.data.provider, 'tavily');
  } finally {
    config.getConfig = original;
    globalThis.fetch = fetch;
    AbortSignal.timeout = timeout;
  }
  console.log('web search fallback: ok');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
