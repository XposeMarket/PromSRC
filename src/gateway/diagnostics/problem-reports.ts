import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';

export const PROBLEM_REPORT_KINDS = ['bug', 'confusing', 'missing_capability', 'wrong_docs', 'other'] as const;
export type ProblemReportKind = typeof PROBLEM_REPORT_KINDS[number];
export type ProblemReportMode = 'off' | 'on_request' | 'auto';

export interface ProblemReportRecord {
  id: string;
  kind: ProblemReportKind;
  subject: string;
  expected: string;
  happened: string;
  workaround: string;
  sessionId: string;
  turnId: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  happenedHash: string;
  /** Set once the report is closed. Absent on open reports. */
  closedAt?: string;
  closedPr?: number;
  closedNote?: string;
}

const MAX_TEXT = 300;
const MAX_REPORTS = 500;
const DEDUPE_MS = 24 * 60 * 60 * 1000;
const LOCK_TIMEOUT_MS = 2_000;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 20;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

export function normalizeProblemReportMode(value: unknown): ProblemReportMode {
  return value === 'on_request' || value === 'auto' ? value : 'off';
}

export function getProblemReportMode(config: any = getConfig().getConfig()): ProblemReportMode {
  return normalizeProblemReportMode(config?.problem_reports?.mode);
}

export function setProblemReportMode(mode: unknown): ProblemReportMode {
  const normalized = normalizeProblemReportMode(mode);
  if (mode !== normalized) throw new Error('mode must be off, on_request, or auto');
  getConfig().updateConfig({ problem_reports: { mode: normalized } } as any);
  return normalized;
}

export function problemReportsPath(workspacePath: string): string {
  return path.join(path.resolve(workspacePath), '.prometheus', 'problem-reports.jsonl');
}

function readProblemReportsFile(workspacePath: string, strict: boolean): ProblemReportRecord[] {
  const file = problemReportsPath(workspacePath);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap((line, index) => {
    if (!line) return [];
    try {
      const item = JSON.parse(line);
      if (item && typeof item.id === 'string') return [item as ProblemReportRecord];
    } catch {}
    if (strict) throw new Error(`Problem report store is malformed at line ${index + 1}; no changes were written.`);
    return [];
  });
}

export function readProblemReports(workspacePath: string): ProblemReportRecord[] {
  return readProblemReportsFile(workspacePath, false);
}

function withProblemReportLock<T>(workspacePath: string, operation: () => T): T {
  const lockFile = `${problemReportsPath(workspacePath)}.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let handle: number | undefined;
  while (handle === undefined) {
    try {
      handle = fs.openSync(lockFile, 'wx', 0o600);
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch (statError: any) {
        if (statError?.code === 'ENOENT') continue;
        throw statError;
      }
      if (Date.now() >= deadline) throw new Error('Problem report store is busy; try again.');
      Atomics.wait(LOCK_SLEEP, 0, 0, LOCK_RETRY_MS);
    }
  }
  try {
    return operation();
  } finally {
    fs.closeSync(handle);
    try { fs.unlinkSync(lockFile); } catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
  }
}

function writeProblemReports(workspacePath: string, reports: ProblemReportRecord[]): void {
  const file = problemReportsPath(workspacePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, reports.map((item) => JSON.stringify(item)).join('\n') + (reports.length ? '\n' : ''), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

/** Closed reports are history, so they make room for open ones first. */
function capReports(reports: ProblemReportRecord[]): ProblemReportRecord[] {
  const excess = Math.max(0, reports.length - MAX_REPORTS);
  const drop = new Set(reports.filter((item) => item.closedAt).slice(0, excess));
  return reports.filter((item) => !drop.has(item)).slice(-MAX_REPORTS);
}

function requiredText(value: unknown, field: string): string {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`${field} is required`);
  if (text.length > MAX_TEXT) throw new Error(`${field} must be 300 characters or fewer`);
  return text;
}

/** A registered tool name or "general". Models often name the action too
 * ("workspace_edit apply_patch"), so a registered leading tool name is kept. */
function reportSubject(subject: string, isRegisteredTool: (name: string) => boolean): string {
  if (subject === 'general' || isRegisteredTool(subject)) return subject;
  const tool = subject.split(/[\s(.:/]/, 1)[0];
  if (tool && tool !== subject && isRegisteredTool(tool)) return tool;
  throw new Error(`Unknown tool subject: ${subject}. Use a registered tool name (for example workspace_edit) or "general".`);
}

export function addProblemReport(
  workspacePath: string,
  input: Record<string, unknown>,
  metadata: { sessionId: string; turnId: string },
  isRegisteredTool: (name: string) => boolean,
  now = new Date(),
): { report: ProblemReportRecord; deduplicated: boolean } {
  const kind = String(input.kind || '') as ProblemReportKind;
  if (!PROBLEM_REPORT_KINDS.includes(kind)) throw new Error(`kind must be one of: ${PROBLEM_REPORT_KINDS.join(', ')}`);
  const subject = reportSubject(requiredText(input.subject, 'subject'), isRegisteredTool);
  const expected = requiredText(input.expected, 'expected');
  const happened = requiredText(input.happened, 'happened');
  const workaround = requiredText(input.workaround, 'workaround');
  const happenedHash = crypto.createHash('sha256').update(happened).digest('hex').slice(0, 16);
  return withProblemReportLock(workspacePath, () => {
    const reports = readProblemReportsFile(workspacePath, true);
    const nowIso = now.toISOString();
    const duplicate = reports.find((item) => {
      const age = now.getTime() - Date.parse(item.lastSeen);
      return !item.closedAt
        && item.subject === subject
        && item.kind === kind
        && item.happenedHash === happenedHash
        && age >= 0
        && age <= DEDUPE_MS;
    });
    if (duplicate) {
      duplicate.count = Math.max(1, Number(duplicate.count) || 1) + 1;
      duplicate.lastSeen = nowIso;
      duplicate.sessionId = metadata.sessionId;
      duplicate.turnId = metadata.turnId;
      writeProblemReports(workspacePath, capReports(reports));
      return { report: duplicate, deduplicated: true };
    }
    const report: ProblemReportRecord = {
      id: `pr_${now.getTime().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      kind, subject, expected, happened, workaround,
      sessionId: metadata.sessionId,
      turnId: metadata.turnId,
      count: 1,
      firstSeen: nowIso,
      lastSeen: nowIso,
      happenedHash,
    };
    reports.push(report);
    writeProblemReports(workspacePath, capReports(reports));
    return { report, deduplicated: false };
  });
}

export function dismissProblemReport(workspacePath: string, id: string): boolean {
  return withProblemReportLock(workspacePath, () => {
    const reports = readProblemReportsFile(workspacePath, true);
    const next = reports.filter((item) => item.id !== id);
    if (next.length === reports.length) return false;
    writeProblemReports(workspacePath, next);
    return true;
  });
}

function parsePrNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : 'invalid';
  if (!text) return undefined;
  const match = /^(?:pr\s*)?#?(\d{1,9})$/i.exec(text);
  const pr = match ? Number(match[1]) : 0;
  if (!pr) throw new Error('Enter a pull request number, for example 1475.');
  return pr;
}

/** Keeps the report as history. Closing it again replaces the PR and note. */
export function closeProblemReport(
  workspacePath: string,
  id: string,
  resolution: { pr?: unknown; note?: unknown } = {},
  now = new Date(),
): ProblemReportRecord | null {
  const closedPr = parsePrNumber(resolution.pr);
  if (resolution.note != null && typeof resolution.note !== 'string') throw new Error('note must be text');
  const closedNote = resolution.note?.trim() || undefined;
  if (closedNote && closedNote.length > MAX_TEXT) throw new Error('note must be 300 characters or fewer');
  return updateReport(workspacePath, id, (report) => Object.assign(report, { closedAt: now.toISOString(), closedPr, closedNote }));
}

export function reopenProblemReport(workspacePath: string, id: string): ProblemReportRecord | null {
  return updateReport(workspacePath, id, (report) => {
    delete report.closedAt;
    delete report.closedPr;
    delete report.closedNote;
  });
}

function updateReport(workspacePath: string, id: string, change: (report: ProblemReportRecord) => void): ProblemReportRecord | null {
  return withProblemReportLock(workspacePath, () => {
    const reports = readProblemReportsFile(workspacePath, true);
    const report = reports.find((item) => item.id === id);
    if (!report) return null;
    change(report);
    writeProblemReports(workspacePath, reports);
    return report;
  });
}

export function closedReportLabel(report: ProblemReportRecord): string {
  return report.closedPr ? `Closed with PR #${report.closedPr}` : 'Closed';
}

export function splitProblemReports(reports: ProblemReportRecord[]) {
  return {
    open: reports.filter((item) => !item.closedAt),
    closed: reports
      .filter((item) => item.closedAt)
      .sort((a, b) => Date.parse(b.closedAt!) - Date.parse(a.closedAt!)),
  };
}

export function clearProblemReports(workspacePath: string): number {
  return withProblemReportLock(workspacePath, () => {
    const count = readProblemReports(workspacePath).length;
    writeProblemReports(workspacePath, []);
    return count;
  });
}

export function groupProblemReports(reports: ProblemReportRecord[]) {
  const groups = new Map<string, ProblemReportRecord[]>();
  for (const report of [...reports].sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen))) {
    const group = groups.get(report.subject) || [];
    group.push(report);
    groups.set(report.subject, group);
  }
  return Array.from(groups, ([subject, items]) => ({
    subject,
    reportCount: items.length,
    occurrenceCount: items.reduce((sum, item) => sum + Math.max(1, Number(item.count) || 1), 0),
    reports: items,
  }));
}
