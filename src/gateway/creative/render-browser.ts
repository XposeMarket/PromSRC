/** The browser and gateway address used to render creative work. */
import fs from 'fs';
import { getConfig } from '../../config/config';
import { resolveBundledPlaywrightChromium } from '../../runtime/dependencies';

export function getGatewayBaseUrl(): string {
  const cfg = getConfig().getConfig() as any;
  const port = Number(cfg?.gateway?.port || 18789);
  return `http://127.0.0.1:${port}`;
}

async function getPlaywrightModuleForCreativeRender(): Promise<any> {
  return Function('return import("playwright")')() as Promise<any>;
}

function findCreativeRenderBrowserExecutable(): string | undefined {
  const bundled = resolveBundledPlaywrightChromium();
  if (bundled) return bundled;
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`,
    process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '',
    process.platform === 'linux' ? '/usr/bin/google-chrome' : '',
    process.platform === 'linux' ? '/usr/bin/google-chrome-stable' : '',
    process.platform === 'linux' ? '/usr/bin/chromium-browser' : '',
    process.platform === 'linux' ? '/usr/bin/chromium' : '',
  ].filter(Boolean) as string[];
  return candidates.find((candidate) => {
    try {
      return fs.existsSync(candidate);
    } catch {
      return false;
    }
  });
}

export async function launchCreativeRenderBrowser(): Promise<any> {
  const pw = await getPlaywrightModuleForCreativeRender();
  const executablePath = findCreativeRenderBrowserExecutable();
  try {
    return await pw.chromium.launch({
      headless: true,
      executablePath,
      args: ['--disable-gpu', '--no-first-run', '--no-default-browser-check'],
    });
  } catch {
    return pw.chromium.launch({
      headless: true,
      args: ['--disable-gpu', '--no-first-run', '--no-default-browser-check'],
    });
  }
}
