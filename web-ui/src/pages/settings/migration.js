// Import from other agents: sources, preview and reports.
import { api } from '../../api.js';
import { escHtml, showConfirm } from '../../utils.js';
import { addProcessEntry } from './missions.js';

// -- Existing setup migration panel ------------------------------------------------------------------------------------------------
let migrationSources = [];
let selectedMigrationSourceId = '';
let selectedMigrationSourcePath = '';
let selectedMigrationSourceKind = '';
let lastMigrationPreview = null;

function migrationOptions(extra = {}) {
  const mode = document.getElementById('migration-mode')?.value || 'user-data';
  return {
    sourceId: selectedMigrationSourceId || undefined,
    sourcePath: selectedMigrationSourcePath || undefined,
    sourceKind: selectedMigrationSourceKind || undefined,
    mode,
    includeSecrets: mode === 'full',
    overwrite: !!document.getElementById('migration-overwrite')?.checked,
    skillConflict: document.getElementById('migration-skill-conflict')?.value || 'skip',
    ...extra,
  };
}

function setMigrationStatus(message, tone = 'muted') {
  const el = document.getElementById('migration-status');
  if (!el) return;
  const colors = { muted: 'var(--muted)', ok: 'var(--ok)', warn: '#9a6700', err: 'var(--err)' };
  el.style.color = colors[tone] || colors.muted;
  el.textContent = message || '';
}

function migrationSummary(report) {
  const s = report?.summary || {};
  return `${s.migrated || 0} importable · ${s.conflict || 0} conflicts · ${s.archived || 0} archived · ${s.skipped || 0} skipped`;
}

function renderMigrationSources() {
  const el = document.getElementById('migration-sources-list');
  if (!el) return;
  if (!migrationSources.length) {
    el.innerHTML = '<div style="border:1px dashed var(--line);border-radius:10px;padding:10px;color:var(--muted);font-size:12px">No Hermes or OpenClaw folders found automatically. Use a custom source folder below.</div>';
    return;
  }
  if (!selectedMigrationSourceId) selectedMigrationSourceId = migrationSources[0].id;
  el.innerHTML = migrationSources.map((source) => {
    const selected = source.id === selectedMigrationSourceId;
    const kind = source.kind === 'hermes' ? 'Hermes' : source.kind === 'openclaw' ? 'OpenClaw' : 'Custom';
    return `
      <label style="display:flex;gap:9px;align-items:flex-start;border:1px solid ${selected ? '#bdd3f6' : 'var(--line)'};border-radius:10px;padding:10px;background:${selected ? '#f0f6ff' : '#fff'};cursor:pointer">
        <input type="radio" name="migration-source" value="${escHtml(source.id)}" ${selected ? 'checked' : ''} style="margin-top:3px" />
        <div style="min-width:0;flex:1">
          <div style="font-size:12px;font-weight:700;color:var(--text)">${kind}</div>
          <div style="font-size:10.5px;color:var(--muted);word-break:break-all;margin-top:2px">${escHtml(source.path || '')}</div>
          <div style="font-size:10.5px;color:var(--muted);margin-top:4px">${escHtml((source.details || []).join(' · ') || 'Candidate source')}</div>
        </div>
      </label>
    `;
  }).join('');
  el.querySelectorAll('[name="migration-source"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      selectedMigrationSourceId = radio.value;
      selectedMigrationSourcePath = '';
      selectedMigrationSourceKind = '';
      lastMigrationPreview = null;
      renderMigrationSources();
      renderMigrationPreview(null);
      setMigrationStatus('Source selected. Preview before importing.');
    });
  });
}

function renderMigrationReports(reports = []) {
  const el = document.getElementById('migration-reports-list');
  if (!el) return;
  if (!reports.length) {
    el.innerHTML = '<div style="font-size:12px;color:var(--muted)">No migration reports yet.</div>';
    return;
  }
  el.innerHTML = reports.slice(0, 6).map((report) => `
    <div style="border:1px solid color-mix(in srgb, var(--text) 8%, transparent);border-radius:9px;padding:8px 10px;margin-bottom:8px;background:var(--panel-2)">
      <div style="display:flex;justify-content:space-between;gap:8px">
        <div style="font-size:12px;font-weight:700;color:var(--text)">${escHtml(report.source || report.sourceKind || 'Migration')}</div>
        <div style="font-size:10px;color:var(--muted)">${escHtml(report.completedAt ? new Date(report.completedAt).toLocaleString() : '')}</div>
      </div>
      <div style="font-size:10.5px;color:var(--muted);margin-top:3px">${escHtml(migrationSummary(report))}</div>
      <div style="font-size:10px;color:var(--muted);word-break:break-all;margin-top:3px">${escHtml(report.outputDir || '')}</div>
    </div>
  `).join('');
}

function renderMigrationPreview(report) {
  const el = document.getElementById('migration-preview');
  if (!el) return;
  if (!report) {
    el.innerHTML = 'No preview yet.';
    return;
  }
  const items = Array.isArray(report.items) ? report.items : [];
  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;gap:10px;align-items:center;margin-bottom:10px">
      <div style="font-size:13px;font-weight:800;color:var(--text)">${escHtml(report.source?.label || 'Migration')}</div>
      <div style="font-size:11px;color:var(--muted)">${escHtml(migrationSummary(report))}</div>
    </div>
    ${items.map((item) => {
      const color = item.status === 'migrated' ? '#166534' : item.status === 'conflict' ? '#9a6700' : item.status === 'error' ? 'var(--err)' : 'var(--muted)';
      return `
        <div style="display:grid;grid-template-columns:86px 1fr;gap:8px;border-top:1px solid var(--line);padding:8px 0">
          <div style="font-size:10.5px;font-weight:800;color:${color};text-transform:uppercase">${escHtml(item.status)}</div>
          <div>
            <div style="font-size:12px;font-weight:700;color:var(--text)">${escHtml(item.label || item.category)}</div>
            <div style="font-size:10.5px;color:var(--muted);line-height:1.55;word-break:break-word">${escHtml(item.reason || item.destination || item.source || '')}</div>
          </div>
        </div>
      `;
    }).join('')}
  `;
}

export async function loadMigrationPanel(force = false) {
  if (!force && migrationSources.length) {
    renderMigrationSources();
    return;
  }
  setMigrationStatus('Scanning for migration sources...');
  try {
    const data = await api('/api/migration/sources');
    migrationSources = Array.isArray(data?.sources) ? data.sources : [];
    if (!selectedMigrationSourceId && migrationSources[0]) selectedMigrationSourceId = migrationSources[0].id;
    renderMigrationSources();
    renderMigrationReports(data?.reports || []);
    setMigrationStatus(migrationSources.length ? `${migrationSources.length} source${migrationSources.length === 1 ? '' : 's'} found.` : 'No automatic sources found.', migrationSources.length ? 'ok' : 'warn');
  } catch (err) {
    setMigrationStatus(`Scan failed: ${err.message}`, 'err');
  }
}

async function previewSelectedMigration() {
  if (!selectedMigrationSourceId && !selectedMigrationSourcePath) {
    setMigrationStatus('Choose a source first.', 'warn');
    return;
  }
  setMigrationStatus('Building migration preview...');
  try {
    const data = await api('/api/migration/preview', {
      method: 'POST',
      body: JSON.stringify(migrationOptions()),
    });
    lastMigrationPreview = data.report;
    renderMigrationPreview(lastMigrationPreview);
    setMigrationStatus('Preview ready. Nothing has been imported yet.', 'ok');
  } catch (err) {
    setMigrationStatus(`Preview failed: ${err.message}`, 'err');
  }
}

async function previewCustomMigration() {
  const customPath = String(document.getElementById('migration-custom-path')?.value || '').trim();
  if (!customPath) {
    setMigrationStatus('Enter a custom source folder first.', 'warn');
    return;
  }
  selectedMigrationSourceId = '';
  selectedMigrationSourcePath = customPath;
  selectedMigrationSourceKind = 'custom';
  await previewSelectedMigration();
}

async function executeSelectedMigration() {
  if (!lastMigrationPreview) {
    await previewSelectedMigration();
    if (!lastMigrationPreview) return;
  }
  const ok = await new Promise((resolve) => showConfirm(
    'Import selected migration data?',
    () => resolve(true),
    () => resolve(false),
    {
      title: 'Import selected migration data?',
      confirmText: 'Import',
      details: 'Prometheus will import compatible files and settings. Existing data is kept unless your conflict options allow updates.',
    }
  ));
  if (!ok) return;
  setMigrationStatus('Importing...');
  try {
    const data = await api('/api/migration/execute', {
      method: 'POST',
      body: JSON.stringify(migrationOptions()),
      timeoutMs: 120000,
    });
    lastMigrationPreview = data.report;
    renderMigrationPreview(lastMigrationPreview);
    setMigrationStatus(`Import complete. Report: ${data.report?.outputDir || ''}`, 'ok');
    addProcessEntry('final', 'Migration import completed.');
    await loadMigrationReportsOnly();
  } catch (err) {
    setMigrationStatus(`Import failed: ${err.message}`, 'err');
    addProcessEntry('error', `Migration failed: ${err.message}`);
  }
}

async function loadMigrationReportsOnly() {
  try {
    const data = await api('/api/migration/reports');
    renderMigrationReports(data?.reports || []);
  } catch {}
}
window.loadMigrationPanel = loadMigrationPanel;
window.previewCustomMigration = previewCustomMigration;
window.previewSelectedMigration = previewSelectedMigration;
window.executeSelectedMigration = executeSelectedMigration;
