import fs from 'node:fs';
import path from 'node:path';
import type { BrowserWindow, Rectangle } from 'electron';

/** Taille et position mémorisées de la fenêtre principale (fichier JSON 0600). */

export interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized: boolean;
}

export const DEFAULT_STATE: WindowState = { width: 1280, height: 820, maximized: false };
const MIN_W = 900;
const MIN_H = 600;

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && Math.abs(v) < 100_000;
}

/** Lit l'état ; ignore tout fichier absent, illisible ou hors des écrans disponibles. */
export function loadWindowState(file: string, workAreas: Rectangle[]): WindowState {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ...DEFAULT_STATE };
  }
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_STATE };
  const r = raw as Record<string, unknown>;
  if (!isInt(r.width) || !isInt(r.height)) return { ...DEFAULT_STATE };
  const state: WindowState = {
    width: Math.max(MIN_W, r.width),
    height: Math.max(MIN_H, r.height),
    maximized: r.maximized === true,
  };
  if (isInt(r.x) && isInt(r.y)) {
    const x = r.x;
    const y = r.y;
    // La barre de titre doit rester visible sur un écran existant.
    const visible = workAreas.some(
      (a) => x + 100 > a.x && x < a.x + a.width - 100 && y >= a.y - 10 && y < a.y + a.height - 50,
    );
    if (visible) {
      state.x = x;
      state.y = y;
    }
  }
  return state;
}

export function saveWindowState(file: string, win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  const b = win.getNormalBounds();
  const state: WindowState = { width: b.width, height: b.height, x: b.x, y: b.y, maximized: win.isMaximized() };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  } catch {
    // Non bloquant.
  }
}

/** Enregistre l'état après chaque déplacement / redimensionnement (différé) et à la fermeture. */
export function trackWindowState(file: string, win: BrowserWindow): void {
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => saveWindowState(file, win), 500);
  };
  win.on('resize', schedule);
  win.on('move', schedule);
  win.on('maximize', schedule);
  win.on('unmaximize', schedule);
  win.on('close', () => {
    if (timer) clearTimeout(timer);
    saveWindowState(file, win);
  });
}
