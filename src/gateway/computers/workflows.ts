/**
 * Work the owner approved once so it can run without being asked again: one
 * schedule or one agent, on one computer, in one project folder.
 *
 * Home signs each approval and keeps the list of active ones in its vault, so
 * editing the state file can neither create one nor bring a removed one back.
 */
import crypto from 'crypto';
import { ComputerError, sign, verify, type KeyPair } from './protocol';

export type Caller = {
  kind: 'chat' | 'helper' | 'schedule' | 'agent' | 'other';
  id: string;
  label: string;
  /** A chat in the Prometheus app itself, not one that came in over a messenger. One yes covers all of those. */
  own?: boolean;
  /** False for a page: it uses a yes the owner gave before, and never asks for one. */
  asks?: false;
  /** Where approval cards appear. */
  chatId: string;
  /** Fingerprint of what it was told to do. A changed one is a different workflow. */
  digest?: string;
  /** Looks again, because time passes between asking and doing. */
  again?: () => Caller;
};
/** `run` brings its project up to date first and may bring named results to a results folder. `bring_home` writes into the project here. */
export type Operation = 'run' | 'copy' | 'bring' | 'bring_home' | 'forget' | 'port' | 'place';
export type Request = { op: Operation; deviceId: string; projectId?: string; command?: string; minutes: number;
  /** Set when it would replace files changed there or remove many. */
  force?: boolean };

export type Workflow = {
  v: 1; id: string; kind: 'schedule' | 'agent'; callerId: string; callerLabel: string; callerDigest: string;
  deviceId: string; deviceName: string; projectId: string; projectLabel: string;
  /** Exact commands. Empty means any command in that project folder. */
  commands: string[]; maxMinutes: number; approvedAt: number;
};
export type SavedWorkflow = { grant: Workflow; sig: string; uses: number; lastUsedAt?: number; recent: Array<{ at: number; jobId: string; command: string }> };

export type ActiveIds = { get: () => string[]; set: (ids: string[]) => void };

/**
 * Commands that reach outside the project: publishing, pushing, sending, paying.
 * An approved workflow does not cover them, so they ask each time. This reads
 * the command text only. A script it runs can still do these things, which is
 * why the approval card says what kind of trust is being given.
 */
export function reachesOutside(command: string): string {
  // "C:\\tools\\git.exe" push and 'git' push are the same command.
  const text = command.toLowerCase().replace(/["'^\`]/g, '').replace(/\b([\w-]+)\.(exe|cmd|bat|com|ps1)\b/g, '$1').replace(/\s+/g, ' ');
  // Letters are kept as written for curl: -f means "fail", -F sends a form. Options may be joined to their value.
  // The rest of the line counts, because an address in quotes may hold any sign.
  if (/\b[Cc][Uu][Rr][Ll](\.exe)?["']?(?=\s)[^]*?\s["']?(-[a-zA-Z]*[dFTXK]|--(data|form|json|upload-file|request|url-query|config))/.test(command)) return 'sends data to the internet';
  if (/(^|[;&|(]\s*)(http|https|xhs?|curlie)\s/.test(text)) return 'sends data to the internet';
  if (/(^|\s)-e(nc|ncodedcommand|c)?\s+[a-z0-9+/=]{16,}|\b(iex|invoke-expression)\b|(^|[;&|]\s*)eval\s|\|\s*(sh|bash|zsh|node|python3?|powershell|pwsh|cmd)\b/.test(text)) return 'runs text that cannot be read here';
  if (/\b(npm|pnpm|yarn|bun|cargo|gem|poetry|dotnet nuget)\s+(\S+\s+)*(publish|push)\b|\btwine\s+upload\b/.test(text)) return 'publishes a package';
  if (/\bgit\s+(\S+\s+)*(push|send-email)\b|\bgh\s+\S/.test(text)) return 'pushes to a remote repository';
  if (/\b(vercel|netlify|wrangler|firebase|flyctl|fly|railway|heroku|surge|eas|fastlane)\b|\bbutler\s+push\b|\b(docker|podman)\s+(\S+\s+)*push\b|\b(aws|gcloud|gsutil|az|azcopy|kubectl|terraform|pulumi|s3cmd|rclone|doctl)\s/.test(text)) return 'deploys or changes an online service';
  if (/\b(ssh|scp|sftp|ftp|telnet|nc|ncat|netcat|socat)\s|\brsync\b[^;&|]*\S+:/.test(text)) return 'connects to another computer';
  if (/\bwget\b[^;&|]*--(post-data|post-file|body-data|body-file|method)\b/.test(text)
    || /\b(invoke-restmethod|invoke-webrequest|irm|iwr)\b[^;&|]*-(m|me|met|meth|metho|method|b|bo|bod|body|in|inf|infi|infil|infile|form)\b/.test(text) || /\bstart-bitstransfer\b[^;&|]*upload|\bbitsadmin\b/.test(text)) return 'sends data to the internet';
  if (/\b(send-mailmessage|sendmail|mailx?|mutt|msmtp)\b|\bosascript\b[^;&|]*\b(mail|messages)\b/.test(text)) return 'sends a message';
  return '';
}

export class Workflows {
  constructor(private saved: SavedWorkflow[], private readonly keys: KeyPair, private readonly active: ActiveIds) {}

  all(): SavedWorkflow[] { return this.saved; }

  list(): SavedWorkflow[] {
    const active = new Set(this.active.get());
    return this.saved.filter((item) => active.has(item.grant.id) && verify(this.keys.publicKey, 'workflow', item.grant, item.sig));
  }

  /** The approval that covers this exact request, or why there is none. */
  match(caller: Caller, request: Request): { workflow: SavedWorkflow } | { why: string } {
    if (caller.kind !== 'schedule' && caller.kind !== 'agent') return { why: '' };
    const mine = this.list().filter(({ grant }) => grant.kind === caller.kind && grant.callerId === caller.id);
    if (!mine.length) return { why: 'The owner has not approved this workflow yet.' };
    const here = mine.filter(({ grant }) => grant.deviceId === request.deviceId && grant.projectId === request.projectId);
    if (!here.length) return { why: 'This workflow is approved for a different computer or project.' };
    const same = here.filter(({ grant }) => Boolean(caller.digest) && grant.callerDigest === caller.digest);
    if (!same.length) return { why: 'Its instructions changed after it was approved.' };
    if (request.op === 'bring_home') return { why: 'Changing files on this computer always needs its own approval.' };
    if (request.op === 'place') return { why: 'Working in a project there needs a chat with the owner.' };
    if (request.op === 'port') return { why: 'Opening a port of that computer needs a chat with the owner.' };
    if (request.op === 'forget') return { why: 'Deleting a project folder always needs its own approval.' };
    if (request.force) return { why: 'This may replace or remove files on that computer, which needs its own approval.' };
    const { command } = request;
    // Approved for named commands means those commands, with their project copied first. Nothing else.
    const fits = same.find(({ grant }) => request.minutes <= grant.maxMinutes && (!grant.commands.length || (request.op === 'run' && command !== undefined && grant.commands.includes(command))));
    if (!fits) return { why: 'This is outside what was approved for this workflow.' };
    const outside = command === undefined ? '' : reachesOutside(command);
    return outside ? { why: `This command ${outside}, which always needs its own approval.` } : { workflow: fits };
  }

  /** Only called after the owner approved exactly this. */
  add(grant: Omit<Workflow, 'v' | 'id' | 'approvedAt'>): SavedWorkflow & { replaced: string[] } {
    const full: Workflow = { v: 1, id: crypto.randomUUID(), ...grant, approvedAt: Date.now() };
    const item: SavedWorkflow = { grant: full, sig: sign(this.keys.privateKey, 'workflow', full), uses: 0, recent: [] };
    // A new approval for the same caller, computer and project replaces the old one.
    const replaced = this.list().filter(({ grant: old }) => old.kind === full.kind && old.callerId === full.callerId && old.deviceId === full.deviceId && old.projectId === full.projectId).map(({ grant: old }) => old.id);
    this.active.set([...this.active.get().filter((id) => !replaced.includes(id)), full.id]);
    this.saved = [...this.saved.filter(({ grant: old }) => !replaced.includes(old.id)), item];
    return { ...item, replaced };
  }

  used(item: SavedWorkflow, jobId: string, command: string): void {
    item.uses += 1;
    item.lastUsedAt = Date.now();
    item.recent = [{ at: item.lastUsedAt, jobId, command: command.slice(0, 200) }, ...item.recent].slice(0, 20);
  }

  remove(match: (grant: Workflow) => boolean): Workflow[] {
    const gone = this.list().filter(({ grant }) => match(grant)).map(({ grant }) => grant);
    const ids = new Set(gone.map((grant) => grant.id));
    if (ids.size) this.active.set(this.active.get().filter((id) => !ids.has(id)));
    this.saved = this.saved.filter(({ grant }) => !ids.has(grant.id));
    return gone;
  }

  find(id: string): Workflow {
    const wanted = String(id || '').trim().toLowerCase();
    const found = wanted.length < 8 ? [] : this.list().filter(({ grant }) => grant.id.startsWith(wanted));
    if (found.length !== 1) throw new ComputerError('not_found', 'No approved workflow has that id.');
    return found[0].grant;
  }
}
