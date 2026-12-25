// One card per thread, plus one per distinct message sent to it.
export function threadLinkItems(message) {
  const items = (Array.isArray(message?.richArtifacts) ? message.richArtifacts : [])
    .filter((artifact) => artifact?.type === 'thread_links')
    .flatMap((artifact) => (Array.isArray(artifact.items) ? artifact.items : []))
    .filter((item) => String(item?.sessionId || '').trim());
  const messaged = new Set(items.filter((item) => item.message).map((item) => item.sessionId));
  const seen = new Set();
  return items.filter((item) => {
    if (!item.message && messaged.has(item.sessionId)) return false;
    const key = `${item.sessionId}\n${item.message || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
