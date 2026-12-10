// Génère build/icon.png (1024 × 1024) à partir de src/app/icon.svg, pour electron-builder
// (converti en .icns / .ico à l'empaquetage) et la fenêtre Electron.
// Usage ponctuel : `node scripts/make-icon.mjs` (utilise `sharp`, déjà présent via Next).
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { ROOT } from './standalone.mjs';

const SIZE = 1024;
// Marge de la grille d'icônes macOS : motif de 824 px centré.
const INNER = 824;
const svg = fs.readFileSync(path.join(ROOT, 'src', 'app', 'icon.svg'));
const inner = await sharp(svg, { density: Math.ceil((INNER / 32) * 72) }).resize(INNER, INNER).png().toBuffer();
fs.mkdirSync(path.join(ROOT, 'build'), { recursive: true });
await sharp({ create: { width: SIZE, height: SIZE, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  .composite([{ input: inner, gravity: 'center' }])
  .png()
  .toFile(path.join(ROOT, 'build', 'icon.png'));
console.warn('[desktop] build/icon.png généré.');
