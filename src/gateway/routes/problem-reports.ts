import type { Router, Response } from 'express';
import { getConfig } from '../../config/config';
import { clearProblemReports, closedReportLabel, closeProblemReport, dismissProblemReport, getProblemReportMode, groupProblemReports, readProblemReports, reopenProblemReport, setProblemReportMode, splitProblemReports } from '../diagnostics/problem-reports';

function sendReports(res: Response, workspace: string) {
  const { open, closed } = splitProblemReports(readProblemReports(workspace));
  res.json({
    mode: getProblemReportMode(),
    total: open.length,
    groups: groupProblemReports(open),
    closed: closed.map((report) => ({ ...report, closedLabel: closedReportLabel(report) })),
  });
}

export function registerProblemReports(router: Router) {
  router.get('/api/problem-reports', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      sendReports(res, getConfig().getWorkspacePath());
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.patch('/api/problem-reports', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const workspace = getConfig().getWorkspacePath();
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const actions = ['mode', 'close', 'reopen', 'dismiss', 'clear'].filter(key => Object.prototype.hasOwnProperty.call(body, key));
      if (actions.length !== 1) {
        res.status(400).json({ error: 'Provide exactly one of: mode, close, reopen, dismiss, or clear.' });
        return;
      }
      if (actions[0] === 'mode') setProblemReportMode(body.mode);
      else if (actions[0] !== 'clear') {
        const action = actions[0];
        const value = action === 'close' ? body.close?.id : body[action];
        const id = typeof value === 'string' ? value.trim() : '';
        if (!id) {
          res.status(400).json({ error: action === 'close' ? 'close must include a report id.' : `${action} must be a report id.` });
          return;
        }
        const found = action === 'close' ? closeProblemReport(workspace, id, body.close)
          : action === 'reopen' ? reopenProblemReport(workspace, id)
            : dismissProblemReport(workspace, id);
        if (!found) {
          res.status(404).json({ error: 'Problem report not found.' });
          return;
        }
      } else if (body.clear === true) clearProblemReports(workspace);
      else {
        res.status(400).json({ error: 'clear must be true.' });
        return;
      }
      sendReports(res, workspace);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });
}
