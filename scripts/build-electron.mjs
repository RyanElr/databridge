// `npm run build:electron` : compile le processus principal Electron (electron/ → dist-electron/)
// et y copie l'icône de l'application.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ROOT } from './standalone.mjs';

const OUT = path.join(ROOT, 'dist-electron');
fs.rmSync(OUT, { recursive: true, force: true });

const require = createRequire(import.meta.url);
const tsc = require.resolve('typescript/bin/tsc');
const r = spawnSync(process.execPath, [tsc, '-p', path.join(ROOT, 'electron', 'tsconfig.json')], {
  stdio: 'inherit',
  shell: false,
  windowsHide: true,
});
if (r.status !== 0) process.exit(r.status ?? 1);

const icon = path.join(ROOT, 'build', 'icon.png');
if (fs.existsSync(icon)) fs.copyFileSync(icon, path.join(OUT, 'icon.png'));
else console.warn('[desktop] build/icon.png absent : lancez `node scripts/make-icon.mjs`.');
