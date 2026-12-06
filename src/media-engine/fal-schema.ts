/** Public schema IDs and OpenAPI path keys don't always spell the namespace the same way. */
export async function fetchFalSubmitSchema(endpoint: string, timeoutMs: number) {
  const legacy = endpoint.replace(/^fal-ai\//, '');
  const ids = [...new Set([endpoint, legacy])];
  for (const id of ids) {
    const url = new URL('https://fal.ai/api/openapi/queue/openapi.json');
    url.searchParams.set('endpoint_id', id);
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 404 && id !== legacy) continue;
    if (!response.ok) throw new Error(`fal schema fetch failed (${response.status}) for ${endpoint}`);
    const root: any = await response.json();
    for (const key of ids) {
      const post = root?.paths?.[`/${key}`]?.post;
      if (post) return { root, post };
    }
    break;
  }
  throw new Error(`fal schema has no submit path for ${endpoint}`);
}
