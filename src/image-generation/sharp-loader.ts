/**
 * Loads the native `sharp` image library on first use instead of at gateway
 * import time (it and its dependencies cost ~40-60 ms of every boot, while only
 * image resize/normalize paths need it). Same module object as `import sharp`.
 */
type Sharp = typeof import('sharp');

/** Node's require cache memoizes the module; no module-level state here. */
export function loadSharp(): Sharp {
  const mod: any = require('sharp');
  return (mod?.default || mod) as Sharp;
}
