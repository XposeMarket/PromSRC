/** Definition and switch only, so the tool builder does not load the feature while it is off. */
import { getConfig } from '../../config/config';
import { LIMITS } from './protocol';

/** Read on every use, so turning the feature off takes effect at once. */
export function computersEnabled(): boolean {
  try { return (getConfig().getConfig() as any)?.computers?.enabled === true; } catch { return false; }
}

export const COMPUTER_OPS_TOOL = {
  type: 'function' as const,
  function: {
    name: 'computer_ops',
    description:
      'Run one command on another computer the owner has joined (for example a Mac, to test there), and get back its output and changed files. '
      + 'Start with action "list" to see which computers are online, their system, shell and tools; write the command for that computer\'s shell, not this one\'s. '
      + 'The first run in a chat shows the owner an approval card and waits. After a yes, this chat can keep using that computer for up to 8 hours without asking. Use action "end" as soon as the owner says to stop using it. Each job gets a new empty folder holding only the files you send, so include setup such as "npm ci" in the command. '
      + 'Changed files come back into the workspace under computer-jobs/<job>/files; your originals are never touched. '
      + 'If a job ends as unknown, do not repeat it: tell the owner what may have happened.',
    parameters: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'run', 'status', 'cancel', 'end', 'add', 'remove', 'clear'], description: 'list computers; run a command; status or cancel of a job; end this chat\'s use of a computer and stop what it is running there; add a computer (returns a line to paste into its Terminal or PowerShell); remove a computer; clear a job whose ending is unknown after the owner checked it.' },
        computer: { type: 'string', description: 'For run, end and remove: computer name or id from list. For add: optional name to give it.' },
        command: { type: 'string', description: 'For run: the exact command, in that computer\'s shell.' },
        purpose: { type: 'string', description: 'For run: one short sentence for the owner saying what this does and why.' },
        folder: { type: 'string', description: 'For run: folder on this computer whose saved files are sent. The command starts in a copy of it. Leave out to send no files.' },
        paths: { type: 'array', items: { type: 'string' }, description: 'For run: only send these files or subfolders of folder.' },
        executable: { type: 'array', items: { type: 'string' }, description: 'For run: files in folder that must be executable, when this computer cannot tell.' },
        max_minutes: { type: 'number', description: `For run: stop after this long. Default 10, max ${LIMITS.maxMinutes}.` },
        job_id: { type: 'string', description: 'For status, cancel and clear.' },
        wait_seconds: { type: 'number', description: 'How long to wait for the job to end before returning. Default 120 for run, 0 for status. Max 900.' },
      },
    },
  },
};
