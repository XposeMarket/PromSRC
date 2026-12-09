import fs from 'fs';
import path from 'path';
import os from 'os';
import { getPrometheusLayout } from '../runtime/storage-layout.js';
import { parseExtensionDescriptor } from './schema.js';
import type { LoadedExtensionDescriptor } from './types.js';

export const EXTENSION_DESCRIPTOR_FILENAME = 'prometheus.extension.json';

function walkForDescriptorFiles(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const files: string[] = [];
  const stack = [rootDir];

  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (entry.isFile() && entry.name === EXTENSION_DESCRIPTOR_FILENAME) {
        files.push(abs);
      }
    }
  }

  return files.sort((a, b) => a.localeCompare(b));
}

export function resolveUserPluginsDir(): string {
  // Extension discovery must remain independent from ConfigManager startup.
  // In layout v2 executable user extensions are application/runtime state,
  // unlike authored skills which live in the user's portable workspace.
  const layout = getPrometheusLayout();
  if (layout.mode === 'canonical') return layout.runtime.plugins;

  // Preserve exact pre-v2 resolution while legacy mode is active.
  const projectConfig = path.join(__dirname, '..', '..', '.prometheus');
  const configDir = process.env.PROMETHEUS_DATA_DIR
    ? path.join(process.env.PROMETHEUS_DATA_DIR, '.prometheus')
    : fs.existsSync(projectConfig) ? projectConfig : path.join(os.homedir(), '.prometheus');
  return path.join(configDir, 'user-plugins');
}

export function loadUserExtensionDescriptors(): LoadedExtensionDescriptor[] {
  const userDir = resolveUserPluginsDir();
  const descriptorFiles = walkForDescriptorFiles(userDir);
  const loaded: LoadedExtensionDescriptor[] = [];
  // One malformed user plugin must not hide every other installed plugin.
  for (const sourcePath of descriptorFiles) {
    try {
      const raw = JSON.parse(fs.readFileSync(sourcePath, 'utf-8'));
      const parsed = parseExtensionDescriptor(raw, sourcePath);
      // Anything in the user plugins dir is user-installed. It never gets bundled trust,
      // whatever its manifest says (or omits): tool ownership and gating key off this.
      const trustLevel = parsed.trustLevel && parsed.trustLevel !== 'bundled' ? parsed.trustLevel : 'local';
      loaded.push({ ...parsed, trustLevel, sourcePath });
    } catch (err: any) {
      console.warn(`[extensions] Skipped user plugin ${sourcePath}: ${String(err?.message || err).slice(0, 400)}`);
    }
  }
  return loaded;
}

export function resolveBundledExtensionsDir(): string {
  return path.join(__dirname, 'bundled');
}

export function loadBundledExtensionDescriptors(): LoadedExtensionDescriptor[] {
  const bundledDir = resolveBundledExtensionsDir();
  const descriptorFiles = walkForDescriptorFiles(bundledDir);

  return descriptorFiles.map((sourcePath) => {
    const raw = JSON.parse(fs.readFileSync(sourcePath, 'utf-8'));
    const descriptor = parseExtensionDescriptor(raw, sourcePath);
    return { ...descriptor, sourcePath };
  });
}
