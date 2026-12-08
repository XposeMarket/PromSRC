// Markup for the desktop Save image / Copy image bar. Only the static string lives here
// so the shared mobile chat slice never imports the desktop handlers (desktop-image-actions.js).
// Renderer only: an explicit click, no clipboard reads, preload bridge or eager image fetches.
// Inline figures and the lightbox show icon-only buttons (aria-label + tooltip keep the name);
// the Electron right-click menu (.prom-image-context) also shows the text label.
const icon = d => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${d}</svg>`;
const button = (action, label, d) => `<button type="button" data-image-action="${action}" aria-label="${label}" title="${label}">${icon(d)}<span class="prom-image-action-label">${label}</span></button>`;
export const imageActions = '<span class="prom-image-actions" role="group" aria-label="Image actions">'
  + button('save', 'Save image', '<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>')
  + button('copy', 'Copy image', '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>')
  + '<span role="status"></span></span>';
