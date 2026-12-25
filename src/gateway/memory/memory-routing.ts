/**
 * Where a durable fact is saved. The one source for this rule: src/config/soul.md carries the same
 * text (checked by memory-routing.regression.ts), and the memory tool block and Dream prompt import it.
 */
export const MEMORY_ROUTING_GUIDE = `Save each fact once, in the narrowest place that will still load when it matters:
- USER.md: who the user is, how they like replies, and standing rules that apply in most chats. The whole file loads into every main chat, so every line has a cost. No project rules, status, history or runbooks.
- SOUL.md: your persona and working principles with this user. It also loads into every main chat. Change it only when the user wants a lasting change in who you are or how you work.
- MEMORY.md: decisions and their reasons, past outcomes, environment facts and lessons. Entries are recalled only when the topic comes up, so name the subject and make each one stand alone.
- AGENTS.md in a project's folder: lasting rules for working in that folder, such as build and test commands, conventions, design rules and things to avoid. It loads in chats of a project linked to that folder, and other coding agents read it too. Edit the existing file. Create one, and tell the user, only when there is a lasting rule and no AGENTS.md or CLAUDE.md yet. Keep it under 6,000 characters, with no secrets or personal details, because it may be committed.
- Project notes: that project's decisions and current status, plus any rule that is private or has no linked folder to live in.
- write_note: progress, open items and anything that expires. BUSINESS.md or entity files: company, client and vendor facts. A skill: a repeatable procedure.
Before writing, look for an existing entry and update it by id instead of adding another. If a rule covers one project, it does not go in USER.md, even when the user states it as a preference. Save nothing for one-off requests or facts the code and docs already show.`;

/** Above this, a file that loads into every chat needs a cleanup. */
export const PROFILE_SIZE_NOTE_CHARS = 16_000;

/**
 * Advice added to a successful USER.md / SOUL.md write from the main chat. Never blocks or moves anything.
 * Callers skip it for agents, which only write their own private memory, and for quarantined text.
 */
export function profileWriteNote(filename: string, content: string, id: string, sessionId?: string): string {
  if (filename !== 'USER.md' && filename !== 'SOUL.md') return '';
  const notes: string[] = [];
  try {
    const store = require('../projects/project-store') as typeof import('../projects/project-store');
    const project = store.findProjectBySessionId(String(sessionId || ''));
    if (project) {
      const notesPath = store.getProjectContextFilePath(project.id);
      const rulesFile = store.projectRulesFile(store.usableProjectFolder(project));
      const home = rulesFile
        ? `put a lasting rule that is safe to commit in ${rulesFile}, and a decision, status or anything private in ${notesPath}`
        : `put it in ${notesPath}`;
      notes.push(`This chat belongs to the project "${project.name}". If this fact only applies there, ${home}. Then delete m:${id} from ${filename}.`);
    }
  } catch { /* the write already succeeded; advice is optional */ }
  if (content.length > PROFILE_SIZE_NOTE_CHARS) {
    notes.push(`${filename} is ${Math.round(content.length / 1000)}k characters and loads into every chat. Tell the user it needs a cleanup. Do not move or delete other entries unless they ask.`);
  }
  return notes.length ? ` ${notes.join(' ')}` : '';
}
