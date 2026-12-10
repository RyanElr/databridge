import { shell, type Session, type WebContents } from 'electron';

/**
 * Sécurité de la fenêtre (cf. ARCHITECTURE H bis) : seule l'origine locale du serveur
 * (`http://127.0.0.1:<port>`) peut être affichée ; tout le reste est refusé, les liens
 * http(s) externes s'ouvrent dans le navigateur du système.
 */

/** Origine exacte d'une URL, `null` si invalide. */
export function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.origin === 'null' ? null : u.origin;
  } catch {
    return null;
  }
}

export function isSameOrigin(url: string, origin: string | null): boolean {
  return origin !== null && originOf(url) === origin;
}

/** URL `blob:` créée par la page locale (téléchargement d'un rapport). */
export function isLocalBlob(url: string, origin: string | null): boolean {
  return origin !== null && url.startsWith('blob:') && originOf(url.slice('blob:'.length)) === origin;
}

/** Vrai pour une URL externe que l'on accepte de confier au navigateur du système. */
export function isExternalWebUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

function openExternally(url: string, origin: string | null): void {
  if (isSameOrigin(url, origin) || !isExternalWebUrl(url)) return;
  void shell.openExternal(url).catch(() => {});
}

/** Restreint la navigation d'un contenu web à l'origine locale. */
export function hardenWebContents(wc: WebContents, getOrigin: () => string | null): void {
  wc.on('will-navigate', (event, url) => {
    const origin = getOrigin();
    if (isSameOrigin(url, origin)) return;
    event.preventDefault();
    openExternally(url, origin);
  });
  wc.on('will-redirect', (event, url) => {
    if (!isSameOrigin(url, getOrigin())) event.preventDefault();
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    const origin = getOrigin();
    // Jamais de seconde fenêtre : une page locale s'ouvre dans la fenêtre principale.
    if (isSameOrigin(url, origin)) void wc.loadURL(url).catch(() => {});
    else openExternally(url, origin);
    return { action: 'deny' };
  });
}

/**
 * Permissions web. Tout est refusé, à une exception près : l'écriture dans le presse-papiers
 * (`clipboard-sanitized-write`) depuis l'origine locale, utilisée par les boutons « Copier »
 * de l'interface. La lecture du presse-papiers reste refusée.
 */
export const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(['clipboard-sanitized-write']);

export function hardenSession(ses: Session, getOrigin: () => string | null): void {
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(ALLOWED_PERMISSIONS.has(permission) && isSameOrigin(details.requestingUrl, getOrigin()));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    const origin = getOrigin();
    return ALLOWED_PERMISSIONS.has(permission) && origin !== null && requestingOrigin === origin;
  });
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  // Téléchargements : uniquement ceux de l'application locale (rapports, archives de sauvegarde).
  ses.on('will-download', (event, item) => {
    const url = item.getURL();
    const origin = getOrigin();
    if (!isSameOrigin(url, origin) && !isLocalBlob(url, origin)) event.preventDefault();
  });
}
