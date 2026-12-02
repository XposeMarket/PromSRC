/**
 * Loads the native `sharp` image library on first use instead of at gateway
 * import time (it and its dependencies cost ~40-60 ms of every boot, while only
 * image resize/normalize paths need it). Same module object as `import sharp`.
 */
type Sharp = typeof import('sharp');

let cached: Sharp | null = null;

export function loadSharp(): Sharp {
  if (!cached) {
    const mod: any = require('sharp');
    cached = (mod?.default || mod) as Sharp;
  }
  return cached;
}
