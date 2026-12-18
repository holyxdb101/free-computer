import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * On minimal Linux containers Chromium's shared libraries and fonts are often absent.
 * The project can carry a local, user-space copy in .browser-libs (see README).
 * On a normal desktop this function does nothing.
 */
export function applyLocalBrowserEnv(): void {
  const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
  const libRoot = path.join(root, '.browser-libs', 'root');
  if (fs.existsSync(libRoot)) {
    const candidates = [
      path.join(libRoot, 'usr', 'lib', 'x86_64-linux-gnu'),
      path.join(libRoot, 'lib', 'x86_64-linux-gnu'),
      path.join(libRoot, 'usr', 'lib', 'x86_64-linux-gnu', 'gconv'),
    ].filter((p) => fs.existsSync(p));
    if (candidates.length > 0) {
      const existing = (process.env.LD_LIBRARY_PATH || '').split(':').filter(Boolean);
      const merged = [...candidates, ...existing.filter((p) => !candidates.includes(p))];
      process.env.LD_LIBRARY_PATH = merged.join(':');
      process.env.FC_BROWSER_ENV_APPLIED = '1';
    }
  }
  const fontConfig = path.join(root, '.browser-libs', 'fonts.conf');
  if (fs.existsSync(fontConfig) && !process.env.FONTCONFIG_FILE) {
    process.env.FONTCONFIG_FILE = fontConfig;
  }
}
