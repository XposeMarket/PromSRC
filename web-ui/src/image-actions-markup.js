// Markup for the desktop Save image / Copy image bar. Only the static string lives here
// so the shared mobile chat slice never imports the desktop handlers (desktop-image-actions.js).
// Renderer only: an explicit click, no clipboard reads, preload bridge or eager image fetches.
export const imageActions = '<span class="prom-image-actions" role="group" aria-label="Image actions"><button type="button" data-image-action="save">Save image</button><button type="button" data-image-action="copy">Copy image</button><span role="status"></span></span>';
