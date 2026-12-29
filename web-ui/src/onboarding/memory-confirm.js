// Final onboarding step: shows the user exactly what will be written into their
// workspace memory files (USER.md / BUSINESS.md / TOOLS.md / MEMORY.md), with
// per-file checkboxes. Nothing is persisted until they hit Save.

// Display-only: hides the stable bullet id comment (<!-- m:xxxxx -->) from the preview.
// Saved content is never changed by this helper.
export function stripMemoryIdsForPreview(text) {
  return String(text || '').replace(/\s*<!--\s*m:[a-z0-9]{4,8}\s*-->/gi, '');
}

// Plain-language size of a proposed change ("Adds 6 lines"), instead of a raw
// character delta that means nothing to a new user.
export function memoryPlanSummary(currentContent, proposedContent) {
  const lines = (text) => stripMemoryIdsForPreview(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const before = new Set(lines(currentContent));
  const added = lines(proposedContent).filter((l) => !before.has(l)).length;
  if (added <= 0) return 'Small wording updates';
  return `Adds ${added} line${added === 1 ? '' : 's'} about you`;
}

export function showMemoryConfirm(profile, opts = {}) {
  const devTest = !!opts.devTest;
  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.id = 'prom-onboarding-root';
    root.innerHTML = `
      <div class="prom-onb-card" role="dialog" aria-modal="true" aria-label="Save onboarding memory">
        <div class="prom-onb-header">
          <div class="prom-onb-step">Step 3 of 3 · Save what you told me</div>
          <button class="prom-onb-skip" data-skip>Skip — don't save anything</button>
        </div>
        <div class="prom-onb-body">
          <h2 class="prom-onb-title">Lock in your starting context</h2>
          <p class="prom-onb-caption">
            Here's what I'd add to my memory based on our conversation. Uncheck
            anything you'd rather not save. You can always edit these files later.
          </p>
          ${devTest ? `<div style="margin-top:10px;padding:10px 12px;background:rgba(163,108,224,0.12);border:1px dashed #a36ce0;border-radius:8px;font-size:12px;color:#7a3ec1;font-weight:600">🧪 Dev test mode — saving is disabled. No memory will be written.</div>` : ''}
          <div data-plans style="margin-top:14px;display:flex;flex-direction:column;gap:10px"></div>
          <div data-error style="display:none;color:var(--err,#c43d3d);font-size:13px;margin-top:10px"></div>
        </div>
        <div class="prom-onb-footer">
          <div style="font-size:11px;color:var(--muted,#888)" data-status>Loading proposed changes…</div>
          <div class="prom-onb-actions">
            <button class="prom-onb-btn primary" data-save disabled>Save selected</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(root);

    const plansEl  = root.querySelector('[data-plans]');
    const saveBtn  = root.querySelector('[data-save]');
    const skipBtn  = root.querySelector('[data-skip]');
    const statusEl = root.querySelector('[data-status]');
    const errorEl  = root.querySelector('[data-error]');

    let plans = [];

    function dismiss() {
      root.style.transition = 'opacity 200ms ease-out';
      root.style.opacity = '0';
      setTimeout(() => root.remove(), 200);
    }

    function fileLabel(p) {
      const parts = p.split(/[\\\/]/);
      return parts[parts.length - 1] || p;
    }

    function renderPlans() {
      const changedPlans = plans.filter(p => p.changed);
      if (!changedPlans.length) {
        plansEl.textContent = 'There are no new changes to save.';
        statusEl.textContent = 'No changes.';
        saveBtn.textContent = 'Continue without saving';
        saveBtn.disabled = false;
        return;
      }
      plansEl.innerHTML = changedPlans.map((p, i) => {
        const proposedText = stripMemoryIdsForPreview(p.proposedContent);
        const summary = memoryPlanSummary(p.currentContent, p.proposedContent);
        const verb = p.exists ? 'Update' : 'Create';
        const proposedEsc = proposedText
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return `
          <div class="prom-onb-plan">
            <label class="prom-onb-plan-head">
              <input type="checkbox" data-plan-idx="${i}" checked class="prom-onb-plan-check"/>
              <div style="flex:1;min-width:0">
                <div class="prom-onb-plan-title">${verb} <code class="prom-onb-plan-file">${fileLabel(p.path)}</code></div>
                <div class="prom-onb-plan-meta">${summary}</div>
              </div>
              <button type="button" data-toggle-idx="${i}" class="prom-onb-plan-toggle">Show preview</button>
            </label>
            <pre data-preview-idx="${i}" class="prom-onb-plan-preview" style="display:none">${proposedEsc}</pre>
          </div>
        `;
      }).join('');

      plansEl.querySelectorAll('[data-toggle-idx]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          const idx = btn.getAttribute('data-toggle-idx');
          const pre = plansEl.querySelector(`[data-preview-idx="${idx}"]`);
          if (!pre) return;
          const open = pre.style.display === 'block';
          pre.style.display = open ? 'none' : 'block';
          btn.textContent = open ? 'Show preview' : 'Hide preview';
        });
      });

      statusEl.textContent = `${changedPlans.length} file${changedPlans.length === 1 ? '' : 's'} ready.`;
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save selected';
    }

    async function loadPlans() {
      try {
        const r = await fetch('/api/onboarding/memory-seed?dryRun=true', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: profile || {}, dryRun: true }),
        });
        if (!r.ok) throw new Error('plan request failed: ' + r.status);
        const data = await r.json();
        plans = Array.isArray(data?.plans) ? data.plans : [];
        renderPlans();
      } catch (e) {
        console.warn('[onboarding] memory-seed dry run failed:', e);
        statusEl.textContent = 'Could not load preview.';
        errorEl.style.display = 'block';
        errorEl.textContent = 'Could not load proposed changes. You can skip this step and edit memory files manually later.';
      }
    }

    async function finish(approvedPaths) {
      if (devTest) { dismiss(); resolve('dev_test_no_write'); return; }
      const saving = approvedPaths.length > 0;
      const label = saveBtn.textContent;
      const disabled = saveBtn.disabled;
      saveBtn.disabled = skipBtn.disabled = true;
      if (saving) saveBtn.textContent = 'Saving…';
      try {
        const r = await fetch('/api/onboarding/memory-seed', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: opts.userId, sessionId: opts.sessionId, approvedPaths, ...(saving ? { profile } : {}) }),
        });
        if (!r.ok) throw new Error('Could not confirm your choice.');
        const receipt = await r.json();
        const confirmed = saving
          ? Array.isArray(receipt.written) && receipt.written.length === approvedPaths.length && approvedPaths.every(path => receipt.written.includes(path))
          : receipt.skipped === true;
        if (!confirmed || receipt.userId !== opts.userId) throw new Error('Incomplete receipt.');
        dismiss();
        resolve(saving ? 'saved' : 'skipped');
      } catch {
        errorEl.style.display = 'block';
        errorEl.textContent = 'Could not confirm your choice. Try again, or reload to review what remains.';
        saveBtn.disabled = disabled;
        skipBtn.disabled = false;
        saveBtn.textContent = label;
      }
    }

    skipBtn.addEventListener('click', () => finish([]));
    if (!profile && !devTest) {
      root.querySelector('.prom-onb-title').textContent = 'Your draft isn’t available';
      root.querySelector('.prom-onb-caption').textContent = 'Your answers were kept in the original tab. Start a new introduction to review what goes into memory, or skip this step.';
      statusEl.textContent = 'No draft in this tab.';
      saveBtn.textContent = 'Start again';
      saveBtn.disabled = false;
      saveBtn.addEventListener('click', () => { dismiss(); resolve('restart'); });
      return;
    }
    saveBtn.addEventListener('click', () => {
      const changed = plans.filter(p => p.changed);
      const paths = changed.filter((_, i) => plansEl.querySelector(`[data-plan-idx="${i}"]`)?.checked).map(p => p.path);
      if (changed.length && !paths.length && !devTest) {
        statusEl.textContent = 'Select a file or choose Skip.';
        return;
      }
      return finish(paths);
    });
    loadPlans();
  });
}
