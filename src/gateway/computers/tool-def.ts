/** Definition and switch only, so the tool builder does not load the feature while it is off. */
import { getConfig } from '../../config/config';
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
      + 'Start with "list" to see which are online, their system, shell, free memory and what the owner wants each for. Write commands for that computer\'s shell, not this one\'s. '
      + 'For a real project use "run" with project: its folder is kept there between runs, only changed files are sent each time, and installed packages stay. Files a run makes stay there until you name them in bring_back or use "bring". '
      + 'Without project each run gets a new empty folder with only the files in folder. '
      + 'Edit such a project on this computer, not over there. '
      + 'A project can also LIVE on another computer, in a real folder there: its chats work in that folder directly. "list" shows them. A chat can work there without a project too. To see how work there is doing, continue one of those chats or start a new one, use prometheus_thread_ops (list and list_projects with computer, read, send, create with computer, and workspace for a project folder); the reply comes back to this chat. '
      + 'When the owner wants to go on with a project on another computer, or have it back here, use "move_project": it changes the working folder, including Git history and unfinished changes. Chats and project records stay on this gateway, which must remain online. This is not an ownership transfer. '
      + 'Work belongs on this computer unless the owner, a project or what a computer is for says otherwise; always name the computer. If it is off, say so; never run the work somewhere else unless the owner agrees. '
      + 'The first use shows the owner an approval card and waits; after a yes the owner\'s app chats and their temporary helpers may use that computer until access is turned off. Schedules and saved agents ask for each run unless the owner approved that workflow ("allow"). '
      + 'If the connection drops, a running job goes on there for a while and reports by itself: follow it with status, never start it again. '
      + 'If a job ends as unknown, do not repeat it: tell the owner what may have happened.',
    parameters: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'run', 'input', 'status', 'cancel', 'open_port', 'close_port', 'copy', 'bring', 'move_project', 'end', 'allow', 'disallow', 'settings', 'forget', 'add', 'remove', 'clear'],
          description: 'list computers, computers waiting to join, projects and approved workflows; run a command; input types into a job started with interactive true; status or cancel of a job; open_port makes a server that runs there answer on this computer too, close_port ends that; copy a project there without running anything; bring files back; move_project moves a whole project so that work goes on there; end this chat\'s use of a computer; allow asks the owner to approve one schedule or agent for one project there; disallow removes that; settings to pause, resume or rename a computer, turn off its use by chats, or note what the owner wants it for; forget deletes the copy of a project there; add a computer that does not run Prometheus (returns a line to paste there; one that does is added by its owner with its pairing code, in Settings > Computers or on the phone); remove a computer; clear a job whose ending is unknown after the owner checked it.',
        },
        computer: text('Name or id from list. Needed for all work there. For move_project: where the project goes; "main" is this main computer. For add: optional name to give it.'),
        command: text('For run: the exact command, in that computer\'s shell.'),
        purpose: text('For run: one short sentence for the owner saying what this does and why.'),
        project: text('Workspace folder of the project, for example games/my-game. The command starts in that folder there. For run and bring also the name or id of a project that lives on that computer: run works in its real folder, bring gets single files of it. For move_project: its name, id or folder; leave out for the project of this chat.'),
        bring_back: list('For run with project: files or folders to bring back when it ends, for example dist or shots/end.png. They go to computer-jobs/<job>/files.'),
        light: { type: 'boolean', description: `For run: true for a local server or quick check that may run beside others. Heavy work runs one at a time; at most ${LIMITS.jobs} jobs in all.` },
        interactive: { type: 'boolean', description: 'For run: true for a command that asks questions or takes typed commands, such as a REPL. Answer it with action input. It has no real terminal, so full-screen programs do not work.' },
        input: text('For input: the text to type. Enter is added.'),
        end_input: { type: 'boolean', description: 'For input: true closes its input afterwards, which ends many programs.' },
        port: { type: 'number', description: 'For open_port and close_port: the port the server listens on over there, for example 5173.' },
        wait_for_turn_minutes: { type: 'number', description: 'For run: wait this long if the computer is busy. Default 0, max 30 in a chat, 240 for schedules and agents.' },
        paths: list('For bring: files or folders in the project there. For run with folder: only send these.'),
        into_project: { type: 'boolean', description: 'For bring: put the files into the project here. A file changed here since is never replaced; both versions are kept.' },
        on_conflict: { type: 'string', enum: ['stop', 'home', 'computer'], description: 'When a file changed on both computers. stop (default) copies nothing and names them. computer is only for "copy" and "move_project". For move_project: home goes on with the version on this main computer, computer with the other one. Ask the owner which.' },
        allow_deletes: { type: 'boolean', description: 'Allow a copy that removes many files there. Deleted files go to that project\'s trash folder.' },
        include: list('For project: ignored files or folders to send too, such as art kept out of git. Remembered.'),
        exclude: list('For project: folders to leave out. Remembered.'),
        folder: text('For run without project: folder here whose saved files are sent. For move_project: the folder with the files, when the project has none linked yet.'),
        to_folder: text('For move_project: full path of the folder it gets. Leave out for the folder it had there before, or a new one.'),
        executable: list('For run with folder: files that must be executable, when this computer cannot tell.'),
        max_minutes: { type: 'number', description: `Stop after this long. Default 10, max ${LIMITS.maxMinutes}.` },
        job_id: text('For input, status, cancel and clear.'),
        wait_seconds: { type: 'number', description: 'How long to wait for the job to end before returning. Default 120 for run, 20 for an interactive one, 0 for status, 5 for input. Max 900, for input 300.' },
        schedule_id: text('For allow: the schedule to approve.'),
        agent_id: text('For allow: the saved agent to approve.'),
        commands: list('For allow: the only commands it may run. Leave out for any command in that project folder.'),
        workflow_id: text('For disallow.'),
        paused: { type: 'boolean', description: 'For settings: true stops all work there until it is set to false.' },
        allow_chats: { type: 'boolean', description: 'For settings: false ends the use of that computer by all chats until the owner allows it again.' },
        note: text('For settings: what the owner wants this computer for, in their own words. Only what they said. An empty text clears it.'),
        name: text('For settings: a new name.'),
      },
    },
  },
};

const COMPUTER_SCREEN_TOOL = {
  type: 'function' as const,
  function: {
    name: 'computer_screen',
    description:
      'See and use the screen of another computer the owner has joined, or a separate browser window there. Every action returns a new picture, so look at it before the next one. '
      + 'For web pages and local servers there, use the browser_ actions: browser_open with url, then browser_click or browser_type with a ref number from the last answer. They work while the screen is locked, and http://localhost means that computer. '
      + 'For other apps use see, open, click, type and key. x and y are counted in the last picture. '
      + 'The first use shows the owner an approval card and waits. If someone is using that computer, it refuses; wait and try again. '
      + 'Never type passwords or codes, also not with a script: the owner signs in there. What you type is part of this chat. Ask the owner before anything that sends, buys, publishes or deletes. '
      + 'To run commands or move files use computer_ops. When finished, use "done".',
    parameters: {
      type: 'object',
      required: ['action', 'computer'],
      properties: {
        action: { type: 'string', enum: ['see', 'click', 'type', 'key', 'scroll', 'drag', 'focus', 'open', 'browser_open', 'browser_see', 'browser_click', 'browser_type', 'browser_key', 'browser_scroll', 'browser_run', 'browser_close', 'done'] },
        computer: text('Name or id from computer_ops list.'),
        purpose: text('One short sentence for the owner saying what this is for. Needed the first time.'),
        x: { type: 'number', description: 'Across, in the last picture.' }, y: { type: 'number', description: 'Down, in the last picture.' },
        to_x: { type: 'number', description: 'For drag.' }, to_y: { type: 'number', description: 'For drag.' },
        ref: { type: 'number', description: 'For browser_click and browser_type: the number of the item in the last answer.' },
        text: text('For type and browser_type.'),
        replace: { type: 'boolean', description: 'For browser_type: replace what is in the field.' }, submit: { type: 'boolean', description: 'For browser_type: press Enter after it.' },
        keys: text('For key and browser_key, for example "enter", "ctrl+s" or "cmd+q".'),
        hold_ms: { type: 'number', description: 'For browser_key: hold it down this long, for example to walk in a game.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean', description: 'Double click.' },
        amount: { type: 'number', description: 'For scroll: steps down, or up when negative.' },
        window: { type: 'number', description: 'For focus, or for see to show only that window: its number from the last answer.' },
        app: text('For open: the name of an app there, or a web address for its own browser.'),
        url: text('For browser_open.'), width: { type: 'number', description: 'For browser_open: page width. Default 1280.' }, height: { type: 'number', description: 'For browser_open: page height. Default 800.' },
        hidden: { type: 'boolean', description: 'For browser_open: true opens it without a window.' },
        script: text('For browser_run: JavaScript to run on the page. The value of the last expression is returned.'),
      },
    },
  },
};
export const computerScreenTool = (): typeof COMPUTER_SCREEN_TOOL => COMPUTER_SCREEN_TOOL;

/**
 * The computers the owner added and what each is for, kept current by the running
 * feature. Part of the description, so every model, schedule and agent sees them
 * without asking. Who is online changes too often for that and goes with the time.
 */
let known = '';
let online = (): string => '';
const names = new Map<string, string>();
/** For people and models, also while the feature is off or that computer was removed. */
export const computerName = (id: string): string => names.get(id) || 'another computer';
export function setKnownComputers(computers: Array<{ id: string; name: string; note?: string }>, now: () => string): void {
  names.clear();
  for (const { id, name } of computers) names.set(id, name);
  known = computers.map(({ name, note }) => (note ? `${JSON.stringify(name)} for ${JSON.stringify(note)}` : JSON.stringify(name))).join('; ');
  online = now;
}
export const knownComputers = (): string => known;
/** One line for each turn. Empty while no other computer was added or the feature is off. */
export function computersNow(): string { return known && computersEnabled() ? online() : ''; }
export function computerOpsTool(): typeof COMPUTER_OPS_TOOL {
  if (!known) return COMPUTER_OPS_TOOL;
  return { ...COMPUTER_OPS_TOOL, function: { ...COMPUTER_OPS_TOOL.function, description: `${COMPUTER_OPS_TOOL.function.description} Computers the owner added: ${known}` } };
}
