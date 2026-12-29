/** Definition and switch only, so the tool builder does not load the feature while it is off. */
import { getConfig } from '../../config/config';
import { TASKS } from './placement';
import { LIMITS } from './protocol';

/** Read on every use, so turning the feature off takes effect at once. */
export function computersEnabled(): boolean {
  try { return (getConfig().getConfig() as any)?.computers?.enabled === true; } catch { return false; }
}

const text = (description: string) => ({ type: 'string', description });
const list = (description: string) => ({ type: 'array', items: { type: 'string' }, description });

const COMPUTER_OPS_TOOL = {
  type: 'function' as const,
  function: {
    name: 'computer_ops',
    description:
      'Use another computer the owner has joined: run commands there, keep a project folder in step with it, and get files back. '
      + 'Start with "list" to see which are online, their system, shell, free memory and which work belongs on which. Write commands for that computer\'s shell, not this one\'s. '
      + 'For a real project use "run" with project: its folder is kept there between runs, only changed files are sent each time, and installed packages stay. Files a run makes stay there until you name them in bring_back or use "bring". '
      + 'Without project each run gets a new empty folder with only the files in folder. '
      + 'Edit project files on this computer, not over there. Leave computer out to use the placement rules. If a computer is off, say so; never run the work somewhere else unless the owner agrees. '
      + 'The first use in a chat shows the owner an approval card and waits; after a yes the chat may go on for up to 8 hours. Schedules and agents ask for each run unless the owner approved that workflow ("allow"). '
      + 'If a job ends as unknown, do not repeat it: tell the owner what may have happened.',
    parameters: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'run', 'status', 'cancel', 'copy', 'bring', 'place', 'end', 'allow', 'disallow', 'set_rule', 'remove_rule', 'settings', 'forget', 'add', 'remove', 'clear'],
          description: 'list computers, projects, rules and approved workflows; run a command; status or cancel of a job; copy a project there without running anything; bring files back; place says where work would run; end this chat\'s use of a computer; allow asks the owner to approve one schedule or agent for one project there; disallow removes that; set_rule or remove_rule for where work goes; settings to pause, resume, rename or keep a computer for tests; forget deletes the copy of a project there; add a computer (returns a line to paste there); remove a computer; clear a job whose ending is unknown after the owner checked it.',
        },
        computer: text('Name or id from list. Leave out for run to use the rules. For add: optional name to give it. For set_rule also "home".'),
        command: text('For run: the exact command, in that computer\'s shell.'),
        purpose: text('For run: one short sentence for the owner saying what this does and why.'),
        project: text('Workspace folder of the project, for example games/my-game. The command starts in that folder there.'),
        task: { type: 'string', enum: [...TASKS], description: 'Kind of work. play is running a game or app on screen, media is recording, rendering or encoding, apple needs a Mac.' },
        bring_back: list('For run with project: files or folders to bring back when it ends, for example dist or shots/end.png. They go to computer-jobs/<job>/files.'),
        light: { type: 'boolean', description: `For run: true for a local server or quick check that may run beside others. Heavy work runs one at a time; at most ${LIMITS.jobs} jobs in all.` },
        wait_for_turn_minutes: { type: 'number', description: 'For run: wait this long if the computer is busy. Default 0, max 30 in a chat, 240 for schedules and agents.' },
        paths: list('For bring: files or folders in the project there. For run with folder: only send these.'),
        into_project: { type: 'boolean', description: 'For bring: put the files into the project here. A file changed here since is never replaced; both versions are kept.' },
        on_conflict: { type: 'string', enum: ['stop', 'home', 'computer'], description: 'When a file changed on both computers. stop (default) copies nothing and names them. computer is only for "copy".' },
        allow_deletes: { type: 'boolean', description: 'Allow a copy that removes many files there. Deleted files go to that project\'s trash folder.' },
        include: list('For project: ignored files or folders to send too, such as art kept out of git. Remembered.'),
        exclude: list('For project: folders to leave out. Remembered.'),
        folder: text('For run without project: folder here whose saved files are sent.'),
        executable: list('For run with folder: files that must be executable, when this computer cannot tell.'),
        max_minutes: { type: 'number', description: `Stop after this long. Default 10, max ${LIMITS.maxMinutes}.` },
        job_id: text('For status, cancel and clear.'),
        wait_seconds: { type: 'number', description: 'How long to wait for the job to end before returning. Default 120 for run, 0 for status. Max 900.' },
        schedule_id: text('For allow: the schedule to approve.'),
        agent_id: text('For allow: the saved agent to approve.'),
        commands: list('For allow: the only commands it may run. Leave out for any command in that project folder.'),
        workflow_id: text('For disallow.'),
        paused: { type: 'boolean', description: 'For settings: true stops all work there until it is set to false.' },
        tests_only: { type: 'boolean', description: 'For settings: true accepts only task test or apple there.' },
        name: text('For settings: a new name.'),
      },
    },
  },
};

/** Where work goes, kept current by the running feature. Part of the description so every model sees it without asking. */
let placement = '';
export function setPlacementText(value: string): void { placement = value; }
export const computerPlacement = (): string => placement;
export function computerOpsTool(): typeof COMPUTER_OPS_TOOL {
  if (!placement) return COMPUTER_OPS_TOOL;
  return { ...COMPUTER_OPS_TOOL, function: { ...COMPUTER_OPS_TOOL.function, description: `${COMPUTER_OPS_TOOL.function.description} Rules set by the owner: ${placement}` } };
}
