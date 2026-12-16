// Only display proposal metadata already offered to the reviewer. No execution policy here.
const text = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
export function reviewFacts(p) {
  const files = Array.isArray(p.affectedFiles) ? p.affectedFiles : [];
  const deleted = files.filter(f=>f?.action==='delete').length;
  const impact = typeof p.estimatedImpact==='string' ? p.estimatedImpact.trim() : '';
  const labels = [p.riskTier==='high' ? 'High risk' : p.riskTier==='low' ? 'Low risk' : '', p.requiresBuild===true && 'Requires build',
    files.length && `${files.length} file${files.length===1?'':'s'}`,
    deleted && `${deleted} deletion${deleted===1?'':'s'}`,
    typeof p.diffPreview==='string' && p.diffPreview.trim() && 'Diff available'];
  const scope = labels.filter(Boolean).join(' · ');
  return `<div class="proposal-review-facts" style="margin:8px 0;font-size:13px;line-height:1.5;overflow-wrap:anywhere">
    ${scope ? `<strong>${scope}</strong>` : ''}
    <div>${impact ? `Estimated impact: ${text(impact)}` : 'Impact not specified'}</div>
    ${deleted && p.status==='pending' ? '<div>Review deletions before approving. Recovery is not guaranteed.</div>' : ''}
  </div>`;
}
export function reviewDiff(p) {
  if (typeof p.diffPreview!=='string' || !p.diffPreview.trim()) return '';
  return `<details style="margin:12px 0;min-width:0"><summary style="cursor:pointer;font-size:14px;font-weight:600;line-height:44px">Preview changes</summary><pre style="font-size:13px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;max-height:48vh;overflow:auto;text-align:left">${text(p.diffPreview)}</pre></details>`;
}
