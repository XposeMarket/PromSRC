/** How much of a file, folder or batch the file tools return inline. */
export const FILE_TOOL_DEFAULT_READ_LINES = 180;
export const FILE_TOOL_DEFAULT_BATCH_FILES = 2;
export const FILE_TOOL_MAX_BATCH_FILES = 8;
export const FILE_TOOL_DEFAULT_BATCH_LINES = 80;
export const FILE_TOOL_MAX_BATCH_LINES = 240;
export const FILE_TOOL_DEFAULT_TREE_DEPTH = 2;
export const FILE_TOOL_DEFAULT_TREE_ENTRIES = 180;
const FILE_TOOL_MAX_LINE_CHARS = 700;
export const FILE_TOOL_BATCH_INLINE_LIMIT_CHARS = 6000;
export const FILE_TOOL_READ_INLINE_LIMIT_CHARS = 12000;
export const FILE_TOOL_TREE_INLINE_LIMIT_CHARS = 8000;

export function trimReturnedFileLine(line: string, maxChars = FILE_TOOL_MAX_LINE_CHARS): string {
  const value = String(line ?? '').replace(/\r$/, '');
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}...[line truncated]`;
}
