/** Thème de l'interface : sombre par défaut, clair disponible. Conservé dans un cookie (rendu serveur sans flash). */
export type Theme = 'dark' | 'light';
export const THEME_COOKIE = 'dbx-theme';
export const DEFAULT_THEME: Theme = 'dark';

export function parseTheme(value: string | undefined | null): Theme {
  return value === 'light' ? 'light' : DEFAULT_THEME;
}

/** Barre latérale repliée (bureau). */
export const SIDEBAR_COOKIE = 'dbx-sidebar';
