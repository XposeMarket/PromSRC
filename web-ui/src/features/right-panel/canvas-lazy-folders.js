// File Canvas workspace tree: GET /api/canvas/files is budgeted (src/gateway/workspace-tree.ts),
// so folders past the budget (and every node_modules) arrive as { children: [], lazy: true }
// and load with ?root=<folder> when the user opens them.

const norm = (value) => String(value || '').replace(/\\/g, '/').trim();

function findFolder(nodes, folderPath) {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (node?.type !== 'dir') continue;
    if (norm(node.path) === folderPath) return node;
    const hit = findFolder(node.children, folderPath);
    if (hit) return hit;
  }
  return null;
}

/** "Loading…" row under an open folder whose children have not loaded yet. */
export function lazyFolderRow(node, isOpen, pad) {
  return isOpen && node?.lazy
    ? `<div style="padding:6px 8px;padding-left:${pad + 30}px;color:var(--muted);font-size:11px">Loading…</div>`
    : '';
}

/** Loads a lazy folder's children in place, then re-renders #canvas-project-tree with renderTree(). */
import { canvasListPages } from './canvas-list-pages.js';
export { canvasListPages };
export async function loadLazyFolder(tree, folderPath, renderTree) {
  const node = findFolder(tree, norm(folderPath));
  if (!node?.lazy || node.loading) return;
  node.loading = true;
  try {
    const data = await canvasListPages({ root: node.path });
    if (data?.success) {
      node.children = Array.isArray(data.files) ? data.files : [];
      node.lazy = false;
    }
  } catch {
    // Stays lazy; opening the folder again retries.
  } finally {
    node.loading = false;
  }
  const el = document.getElementById('canvas-project-tree');
  if (el) el.innerHTML = renderTree();
}
