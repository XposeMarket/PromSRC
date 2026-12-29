import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addProblemReport,
  clearProblemReports,
  closedReportLabel,
  closeProblemReport,
  dismissProblemReport,
  groupProblemReports,
  normalizeProblemReportMode,
  problemReportsPath,
  readProblemReports,
  reopenProblemReport,
  splitProblemReports,
} from './problem-reports';
import { getProblemReportToolDefinitions } from '../tool-builder';
import { buildProblemReportInstruction } from '../prompt-context';
import { resolveToolCapabilityMetadata } from '../tool-capabilities';
import { classifyToolFromManifest } from '../../runtime/tool-category-manifest';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-problem-reports-'));
const validTool = (name: string) => name === 'workspace_read';
const base = {
  kind: 'bug',
  subject: 'workspace_read',
  expected: 'Return the requested lines.',
  happened: 'Returned a stale range.',
  workaround: 'Read the range again.',
};

try {
  assert.equal(problemReportsPath(workspace), path.join(workspace, '.prometheus', 'problem-reports.jsonl'));
  assert.equal(normalizeProblemReportMode('auto'), 'auto');
  assert.equal(normalizeProblemReportMode('on_request'), 'on_request');
  assert.equal(normalizeProblemReportMode('anything-else'), 'off');

  assert.equal(getProblemReportToolDefinitions('off').length, 0, 'off hides the report tool');
  for (const mode of ['on_request', 'auto'] as const) {
    const defs = getProblemReportToolDefinitions(mode);
    assert.equal(defs[0]?.function?.name, 'report_tool_problem');
    assert.equal(defs[0]?.function?.parameters?.properties?.happened?.maxLength, 300);
  }
  assert.equal(buildProblemReportInstruction('off'), '');
  assert.match(buildProblemReportInstruction('on_request'), /Only report tool problems when the user asks/);
  assert.match(buildProblemReportInstruction('auto'), /Report once per problem, then continue/);
  assert.match(buildProblemReportInstruction('auto'), /Never report user code, user content, secrets/);

  assert.throws(() => addProblemReport(workspace, { ...base, subject: 'not_a_tool' }, { sessionId: 's1', turnId: 't1' }, validTool), /Unknown tool subject/);
  assert.throws(() => addProblemReport(workspace, { ...base, subject: 'not_a_tool apply' }, { sessionId: 's1', turnId: 't1' }, validTool), /Unknown tool subject/);
  assert.equal(readProblemReports(workspace).length, 0, 'invalid subjects write nothing');
  assert.throws(() => addProblemReport(workspace, { ...base, happened: 'x'.repeat(301) }, { sessionId: 's1', turnId: 't1' }, validTool), /300 characters or fewer/);

  const first = addProblemReport(workspace, base, { sessionId: 's1', turnId: 't1' }, validTool, new Date('2026-12-20T10:00:00Z'));
  assert.equal(first.deduplicated, false);
  const duplicate = addProblemReport(workspace, base, { sessionId: 's2', turnId: 't2' }, validTool, new Date('2026-12-20T11:00:00Z'));
  assert.equal(duplicate.deduplicated, true);
  assert.equal(duplicate.report.count, 2);
  assert.equal(duplicate.report.sessionId, 's2');
  assert.equal(readProblemReports(workspace).length, 1);

  const later = addProblemReport(workspace, base, { sessionId: 's3', turnId: 't3' }, validTool, new Date('2026-12-21T12:00:01Z'));
  assert.equal(later.deduplicated, false, 'the dedupe window expires after 24 hours');
  const general = addProblemReport(workspace, { ...base, subject: 'general', kind: 'missing_capability', happened: 'No matching capability exists.' }, { sessionId: 's4', turnId: 't4' }, () => false);
  assert.equal(general.report.subject, 'general');
  // Dec 26: "workspace_edit apply_patch" was rejected and the report was lost.
  for (const subject of ['workspace_read range_read', 'workspace_read(action:read)']) {
    const named = addProblemReport(workspace, { ...base, subject, happened: `Action named in ${subject}.` }, { sessionId: 's5', turnId: 't5' }, validTool);
    assert.equal(named.report.subject, 'workspace_read', 'a registered leading tool name is kept');
    assert.equal(dismissProblemReport(workspace, named.report.id), true);
  }

  const groups = groupProblemReports(readProblemReports(workspace));
  assert.equal(groups.find((group) => group.subject === 'workspace_read')?.occurrenceCount, 3);
  assert.equal(dismissProblemReport(workspace, general.report.id), true);
  assert.equal(dismissProblemReport(workspace, general.report.id), false);
  assert.equal(clearProblemReports(workspace), 2);

  const fixed = addProblemReport(workspace, base, { sessionId: 's6', turnId: 't6' }, validTool, new Date('2026-12-22T10:00:00Z')).report;
  const beforeClose = fs.readFileSync(problemReportsPath(workspace), 'utf8');
  for (const pr of ['soon', 0, -5, 1.5, [1475], [], {}, true]) {
    assert.throws(() => closeProblemReport(workspace, fixed.id, { pr }), /pull request number/);
  }
  assert.throws(() => closeProblemReport(workspace, fixed.id, { note: ['x'] }), /note must be text/);
  assert.equal(fs.readFileSync(problemReportsPath(workspace), 'utf8'), beforeClose, 'a rejected close writes nothing');
  assert.equal(closeProblemReport(workspace, 'missing', { pr: 1475 }), null);
  const closedReport = closeProblemReport(workspace, fixed.id, { pr: '#1475', note: 'Port check fixed.' })!;
  assert.equal(closedReport.closedPr, 1475);
  assert.equal(closedReportLabel(closedReport), 'Closed with PR #1475');
  const repeat = addProblemReport(workspace, base, { sessionId: 's7', turnId: 't7' }, validTool, new Date('2026-12-22T11:00:00Z'));
  assert.equal(repeat.deduplicated, false, 'a repeat of a closed problem opens a new report');
  const split = splitProblemReports(readProblemReports(workspace));
  assert.deepEqual([split.open.map((item) => item.id), split.closed.map((item) => item.id)], [[repeat.report.id], [fixed.id]]);
  assert.equal(split.closed[0].count, 1, 'the closed report does not change');
  const reopened = reopenProblemReport(workspace, fixed.id)!;
  assert.deepEqual([reopened.closedAt, reopened.closedPr, reopened.closedNote], [undefined, undefined, undefined]);
  assert.equal(splitProblemReports(readProblemReports(workspace)).open.length, 2);
  assert.equal(closedReportLabel(closeProblemReport(workspace, fixed.id)!), 'Closed', 'a PR is optional');
  assert.equal(clearProblemReports(workspace), 2, 'clear removes open and closed reports');

  const store = problemReportsPath(workspace);
  fs.writeFileSync(store, `${JSON.stringify({ id: 'kept' })}\nnot-json\n`, 'utf8');
  const corruptBefore = fs.readFileSync(store, 'utf8');
  assert.equal(readProblemReports(workspace).length, 1, 'read-only listing tolerates a malformed line');
  assert.throws(() => addProblemReport(workspace, base, { sessionId: 's', turnId: 't' }, validTool), /malformed at line 2/);
  assert.equal(fs.readFileSync(store, 'utf8'), corruptBefore, 'a mutation never rewrites a malformed store');
  assert.equal(clearProblemReports(workspace), 1, 'explicit clear can recover a malformed store');

  const lockFile = `${store}.lock`;
  fs.writeFileSync(lockFile, 'held', 'utf8');
  spawn(process.execPath, ['-e', `setTimeout(() => require('fs').unlinkSync(${JSON.stringify(lockFile)}), 100)`], { stdio: 'ignore', windowsHide: true }).unref();
  const started = Date.now();
  addProblemReport(workspace, base, { sessionId: 'locked', turnId: 'locked' }, validTool);
  assert.ok(Date.now() - started >= 60, 'a competing process lock serializes the mutation');
  clearProblemReports(workspace);
  assert.equal(readProblemReports(workspace).length, 0);

  for (let index = 0; index < 501; index += 1) {
    addProblemReport(workspace, { ...base, happened: `Failure ${index}` }, { sessionId: 's', turnId: `t${index}` }, validTool, new Date(1_700_000_000_000 + index));
  }
  const capped = readProblemReports(workspace);
  assert.equal(capped.length, 500);
  assert.equal(capped[0].happened, 'Failure 1', 'the oldest report is trimmed first');

  closeProblemReport(workspace, capped[400].id);
  addProblemReport(workspace, { ...base, happened: 'One more failure' }, { sessionId: 's', turnId: 't501' }, validTool);
  const recapped = readProblemReports(workspace);
  assert.equal(recapped.length, 500);
  assert.equal(recapped[0].id, capped[0].id, 'a closed report is trimmed before an older open one');
  assert.equal(recapped.some((item) => item.id === capped[400].id), false);

  assert.equal(classifyToolFromManifest('problem_reports'), 'runtime_admin');
  assert.equal(classifyToolFromManifest('report_tool_problem'), null);
  assert.equal(resolveToolCapabilityMetadata('report_tool_problem', undefined, {}).localWrite, true);
  assert.equal(resolveToolCapabilityMetadata('problem_reports', undefined, { action: 'list' }).readOnly, true);
  assert.equal(resolveToolCapabilityMetadata('problem_reports', undefined, { action: 'dismiss' }).localWrite, true);
  assert.equal(resolveToolCapabilityMetadata('problem_reports', undefined, { action: 'close' }).localWrite, true);
  assert.equal(resolveToolCapabilityMetadata('problem_reports', undefined, { action: 'reopen' }).localWrite, true);
  assert.equal(resolveToolCapabilityMetadata('problem_reports', undefined, { action: 'clear' }).destructive, true);

  console.log('problem reports regression: PASS');
} finally {
  fs.rmSync(workspace, { recursive: true, force: true });
}
