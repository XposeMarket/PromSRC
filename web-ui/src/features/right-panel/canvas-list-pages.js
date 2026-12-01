// Fetch every page of this directory. Descendants marked lazy stay on demand.
const fetchJson = async url => (await fetch(url)).json();
export async function canvasListPages(query, get = fetchJson) {
  const qs = new URLSearchParams(query);
  const read = () => get(`/api/canvas/files?${qs}`);
  const first = await read();
  if (!first?.success) throw new Error(first?.error || 'Could not list folder');
  let page = first;
  while (page.nextCursor) {
    qs.set('cursor', page.nextCursor);
    page = await read();
    if (!page?.success) throw new Error(page?.error || 'Listing expired');
    first.files.push(...page.files);
  }
  return first;
}
export async function galleryTree(root, get) {
  const pending = [root], files = [];
  const collect = node => {
    if (node.type === 'file') files.push(node);
    else if (node.lazy) pending.push(node.path);
    else for (const child of node.children || []) collect(child);
  };
  while (pending.length) {
    const page = await canvasListPages({ root: pending.pop() }, get);
    for (const node of page.files) collect(node);
  }
  return files;
}
