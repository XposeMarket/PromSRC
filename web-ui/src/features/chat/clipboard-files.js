// Keep browser text insertion on mixed text/file pastes; consume file-only pastes.
export function takePastedFiles(event) {
  const data = event.clipboardData;
  const files = [];
  const seen = new Set();
  const add = (file) => {
    if (!file) return;
    const key = `${file.name}:${file.size}:${file.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  };
  Array.from(data?.files || []).forEach(add);
  for (const item of Array.from(data?.items || [])) {
    if (item?.kind !== 'file') continue;
    try { add(item.getAsFile()); } catch { /* an unavailable item must not discard the other files */ }
  }
  if (files.length && !(data?.getData?.('text/plain') || '').trim()) event.preventDefault();
  return files;
}
