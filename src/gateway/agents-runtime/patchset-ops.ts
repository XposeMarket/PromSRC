/** The operations each patchset can run. Everything else has its own tool action. */
export const WORKSPACE_PATCHSET_OPS = ['find_replace', 'replace_lines', 'insert_after', 'delete_lines', 'write_file', 'create_file', 'rename_file'];
export const DEV_SOURCE_PATCHSET_OPS = [
  'find_replace', 'exact_replace', 'delete_exact', 'replace_lines', 'line_replace', 'insert_after', 'insert_after_line',
  'insert_after_anchor', 'delete_lines', 'write_file', 'full_file_write', 'create_file',
];

/** Names every edit whose operation cannot run, or '' when all can. Checked before the first edit is applied. */
export function unusablePatchsetOps(edits: any[], supported: string[]): string {
  const bad = edits.flatMap((edit, i) => {
    const op = String(edit?.op || '').trim().toLowerCase();
    if (supported.includes(op)) return [];
    const file = String(edit?.filename || edit?.file || '');
    return [`edits[${i}]${file ? ` (${file})` : ''} ${op ? `uses unsupported op "${op}"` : `has no op (got keys: ${Object.keys(edit || {}).join(', ') || 'none'})`}`];
  });
  if (!bad.length) return '';
  const separate = edits.some((edit) => ['delete_file', 'append'].includes(String(edit?.op || '').trim().toLowerCase()));
  return `${bad.join('; ')}. A patchset supports: ${supported.join(', ')}.${separate ? ' Take delete_file and append edits out and call each as its own action.' : ''}`;
}
