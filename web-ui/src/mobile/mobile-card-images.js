/**
 * Image sources for mobile rich cards (product carousel, source cards).
 *
 * Product/news tools download each image into the workspace (`imagePath`) and
 * keep the original remote link (`imageUrl`). A bare relative route like
 * `/api/canvas/download?path=...` has no gateway origin and no pairing token,
 * so on a paired phone over a remote/Funnel gateway it 401s and iOS draws a
 * broken "?" box. Route the local copy through the authenticated media
 * builder, and keep the original remote image as a one-shot fallback.
 *
 * Pure (builders are injected) so the contract is testable in node:
 * scripts/test-mobile-card-images.mjs.
 */

function remoteImageUrl(value) {
  const raw = String(value || '').trim();
  return /^https?:\/\//i.test(raw) ? raw : '';
}

/**
 * @param {{ imagePath?: string, imageUrl?: string }} item
 * @param {{ inline: (path: string) => string, preview: (url: string) => string }} build
 *   inline: workspace path -> authenticated gateway URL (buildInlineMediaUrl)
 *   preview: relative gateway route -> authenticated URL or '' (buildMobileVisionPreviewUrl)
 * @returns {{ src: string, fallback: string }}
 */
export function mobileCardImageSources(item, build) {
  const imagePath = String(item?.imagePath || '').trim();
  const rawUrl = String(item?.imageUrl || '').trim();
  const local = imagePath ? String(build.inline(imagePath) || '') : '';
  const remote = remoteImageUrl(rawUrl)
    || (rawUrl && !/^https?:/i.test(rawUrl) ? String(build.preview(rawUrl) || '') : '');
  const src = local || remote;
  const fallback = local && remote && remote !== local ? remote : '';
  return { src, fallback };
}

/**
 * Inline onerror handler: try the fallback once, then run `onFinalError`
 * (a JS statement using `this`). Inline handlers match how the existing
 * mobile cards already hide failed images.
 */
export function mobileCardImageOnError(onFinalError) {
  return `var f=this.getAttribute('data-fallback');if(f){this.removeAttribute('data-fallback');this.src=f;}else{${onFinalError}}`;
}
