/**
 * Processus principal de l'application de bureau DataBridge (cf. ARCHITECTURE H bis).
 *
 * 1. dossier de données = celui du mode navigateur (cf. `dataDir.ts`), données Chromium
 *    à part dans `<dossier>/Electron` ;
 * 2. instance unique (par dossier de données) : un second lancement met la fenêtre au premier plan ;
 * 3. serveur Next autonome dans un `utilityProcess` sur 127.0.0.1 (4477 ou port libre),
 *    attente de `/api/health`, puis fenêtre isolée sur l'origine locale ;
 * 4. fermeture : confirmation si des opérations tournent, arrêt propre du serveur, sortie.
 *
 * Mode développement (`npm run desktop:dev`) : `DATABRIDGE_DESKTOP_DEV_URL` désigne le serveur
 * `next dev` lancé par le script ; aucun serveur n'est lancé ici.
 *
 * Session : le processus principal génère un secret de lancement (32 octets aléatoires), le
 * transmet au serveur par l'environnement du `utilityProcess` et pose le cookie
 * `dbx_session_<port>` (HttpOnly, SameSite=Strict) dans sa session AVANT d'ouvrir la page.
 * Toute requête sans ce cookie reçoit 401 (cf. `src/server/security/sessionAuth.ts`).
 * En mode développement, le secret est fourni par `scripts/desktop-dev.mjs`.
 *
 * Mode masqué de contrôle (`DATABRIDGE_HEADLESS=1`, vérifications automatisées uniquement,
 * JAMAIS dans l'application empaquetée : la variable y est ignorée) :
 * fenêtre jamais affichée ni activée, pas d'icône dans le Dock, aucune boîte de dialogue
 * (la confirmation de fermeture est acceptée et journalisée, un conflit de dossier fait quitter).
 * `DATABRIDGE_HEADLESS_CAPTURE=<chemin absolu .png>` : capture de la page (webContents.capturePage).
 */
import { app, BrowserWindow, dialog, Menu, screen, session, shell } from 'electron';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_NAME, resolveDesktopDataDir, type ResolvedDataDir } from './dataDir.js';
import { buildMenu } from './menu.js';
import {
  choosePort,
  DEFAULT_PORT,
  HOST,
  isDataBridgeServer,
  isPortFree,
  localOrigin,
  sessionCookieHeader,
  sessionCookieName,
} from './net.js';
import { errorPage, startingPage, stoppingPage } from './pages.js';
import { hardenSession, hardenWebContents } from './security.js';
import { countActiveOperations, LocalServer } from './server.js';
import { loadWindowState, saveWindowState, trackWindowState } from './windowState.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const isMac = process.platform === 'darwin';
// Mode masqué réservé au développement : l'application empaquetée ignore ces variables
// (sinon un tiers pourrait la lancer sans fenêtre visible).
const headless = !app.isPackaged && process.env.DATABRIDGE_HEADLESS === '1';
const SECRET_RE = /^[A-Za-z0-9_-]{43,128}$/;
// Secret fourni par `npm run desktop:dev` (serveur `next dev` lancé à part) ; retiré de
// l'environnement pour ne pas être hérité. Ignoré par l'application empaquetée.
const devSessionSecret = process.env.DATABRIDGE_SESSION_SECRET;
delete process.env.DATABRIDGE_SESSION_SECRET;
if (headless && isMac) app.setActivationPolicy('prohibited');

app.setName(APP_NAME);

/* ------------------------------------------------------------------ */
/* Dossier de données et instance unique                               */
/* ------------------------------------------------------------------ */

let dataDir: ResolvedDataDir;
try {
  dataDir = resolveDesktopDataDir();
  fs.mkdirSync(dataDir.dir, { recursive: true, mode: 0o700 });
  if (dataDir.legacy) console.warn(`[desktop] Dossier des données existant repris (ancien nom de l’application) : ${dataDir.dir}`);
} catch (err) {
  const message = `Dossier des données invalide : ${err instanceof Error ? err.message : String(err)}`;
  if (headless) console.error(`[desktop] ${message}`);
  else dialog.showErrorBox(APP_NAME, message);
  app.exit(1);
  throw err;
}
// Données Chromium (cache, stockage web, verrou d'instance unique) séparées des données métier.
app.setPath('userData', path.join(dataDir.dir, 'Electron'));

// Une instance tourne déjà sur ce dossier de données : elle reçoit `second-instance`.
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) app.exit(0);

/* ------------------------------------------------------------------ */
/* État                                                                */
/* ------------------------------------------------------------------ */

let mainWindow: BrowserWindow | null = null;
let server: LocalServer | null = null;
/** Origine autorisée dans la fenêtre (`null` tant que le serveur n'est pas prêt). */
let allowedOrigin: string | null = null;
type Phase = 'running' | 'confirming' | 'stopping' | 'stopped';
let phase: Phase = 'running';
let relaunchOnQuit = false;
/** En-tête `Cookie` des appels internes au serveur (`null` tant qu'il n'est pas prêt). */
let internalCookie: string | null = null;

const getOrigin = () => allowedOrigin;
const windowStateFile = () => path.join(app.getPath('userData'), 'window-state.json');

function devServerUrl(): string | null {
  const raw = process.env.DATABRIDGE_DESKTOP_DEV_URL;
  if (app.isPackaged || raw === undefined || raw === '') return null;
  const u = new URL(raw);
  if (u.protocol !== 'http:' || u.hostname !== HOST || u.port === '') {
    throw new Error('DATABRIDGE_DESKTOP_DEV_URL doit être de la forme http://127.0.0.1:<port>.');
  }
  return u.origin;
}

function serverScriptPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'server', 'server.js')
    : path.join(app.getAppPath(), '.next', 'standalone', 'server.js');
}

function showPage(url: string): void {
  if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(url).catch(() => {});
}

function showError(title: string, message: string): void {
  allowedOrigin = null;
  const page = errorPage({ title, message, logTail: server?.logTail(), dataDir: dataDir.dir });
  if (!mainWindow || mainWindow.isDestroyed()) return;
  void mainWindow.loadURL(page).then(() => captureIfRequested(), () => {});
  if (!headless) mainWindow.show();
}

/** Mode masqué : capture de la page affichée (après un court délai de rendu). */
async function captureIfRequested(): Promise<void> {
  const target = headless ? process.env.DATABRIDGE_HEADLESS_CAPTURE : undefined;
  if (!headless || !target || !path.isAbsolute(target) || !target.endsWith('.png')) return;
  await new Promise((r) => setTimeout(r, 3000));
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const image = await mainWindow.webContents.capturePage(undefined, { stayHidden: true });
    fs.writeFileSync(target, image.toPNG());
    const size = image.getSize();
    console.warn(`[desktop] Capture en mode masqué écrite (${size.width}x${size.height}, vide : ${image.isEmpty() ? 'oui' : 'non'}).`);
  } catch (err) {
    console.error('[desktop] Échec de la capture en mode masqué :', err instanceof Error ? err.message : String(err));
  }
}

/* ------------------------------------------------------------------ */
/* Fenêtre                                                             */
/* ------------------------------------------------------------------ */

function createWindow(): BrowserWindow {
  const stateFile = windowStateFile();
  const state = loadWindowState(
    stateFile,
    screen.getAllDisplays().map((d) => d.workArea),
  );
  const win = new BrowserWindow({
    title: APP_NAME,
    width: state.width,
    height: state.height,
    ...(state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : {}),
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#0d0f0e',
    ...(isMac ? {} : { icon: path.join(here, 'icon.png') }),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  if (state.maximized && !headless) win.maximize();
  trackWindowState(stateFile, win);
  hardenWebContents(win.webContents, getOrigin);
  // Le titre reste celui de l'application.
  win.on('page-title-updated', (e) => e.preventDefault());
  if (!headless) win.once('ready-to-show', () => win.show());
  win.on('close', (e) => {
    if (phase === 'stopped') return;
    e.preventDefault();
    void requestQuit({ confirm: true });
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  return win;
}

function focusWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (headless) {
    console.warn('[desktop] Second lancement : mise au premier plan demandée (fenêtre gardée masquée en mode masqué).');
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/* ------------------------------------------------------------------ */
/* Démarrage                                                           */
/* ------------------------------------------------------------------ */

async function confirmSharedDataDir(): Promise<boolean> {
  // Un serveur en mode navigateur sur 4477 partage (par défaut) le même dossier de données :
  // deux serveurs simultanés se gêneraient (opérations de l'autre marquées « interrupted »).
  if (dataDir.overridden || process.env.DATABRIDGE_PORT) return true;
  if (await isPortFree(DEFAULT_PORT)) return true;
  if (!(await isDataBridgeServer(DEFAULT_PORT))) return true;
  if (headless) {
    console.warn(`[desktop] DataBridge tourne déjà sur ${localOrigin(DEFAULT_PORT)} avec le même dossier des données : fermeture (mode masqué).`);
    return false;
  }
  const r = await dialog.showMessageBox({
    type: 'warning',
    title: APP_NAME,
    message: `DataBridge tourne déjà en mode navigateur sur ${localOrigin(DEFAULT_PORT)}.`,
    detail:
      'Les deux utiliseraient le même dossier des données. Les faire tourner en même temps peut marquer comme interrompues les opérations en cours de l’autre.\n\nArrêter d’abord le serveur du mode navigateur (npm start / npm run dev), puis ouvrir l’application de bureau.',
    buttons: ['Quitter', 'Démarrer quand même'],
    defaultId: 0,
    cancelId: 0,
  });
  return r.response === 1;
}

async function start(): Promise<void> {
  mainWindow = createWindow();
  showPage(startingPage());

  let origin: string;
  let port: number;
  let secret: string;
  try {
    const devUrl = devServerUrl();
    if (devUrl) {
      if (typeof devSessionSecret !== 'string' || !SECRET_RE.test(devSessionSecret)) {
        throw new Error('DATABRIDGE_SESSION_SECRET est absent : lancer l’application de développement avec « npm run desktop:dev ».');
      }
      secret = devSessionSecret;
      origin = devUrl;
      port = Number(new URL(devUrl).port);
      const deadline = Date.now() + 120_000;
      while (!(await isDataBridgeServer(port, 5000))) {
        if (Date.now() > deadline) throw new Error(`Le serveur de développement ${devUrl} n’a pas répondu.`);
        await new Promise((r) => setTimeout(r, 500));
      }
    } else {
      if (!(await confirmSharedDataDir())) {
        phase = 'stopped';
        app.quit();
        return;
      }
      port = await choosePort();
      secret = randomBytes(32).toString('base64url');
      server = new LocalServer({
        serverScript: serverScriptPath(),
        entryScript: path.join(here, 'serverEntry.js'),
        port,
        dataDir: dataDir.dir,
        sessionSecret: secret,
      });
      server.onUnexpectedExit = (exit) => {
        if (phase !== 'running') return;
        showError('Le serveur local s’est arrêté de façon inattendue', `Code de sortie : ${exit.code}.`);
      };
      if (!fs.existsSync(serverScriptPath())) {
        throw new Error(`Fichiers du serveur introuvables (${serverScriptPath()}). Lancer d’abord « npm run build ».`);
      }
      server.start();
      await server.waitUntilHealthy();
      origin = server.origin;
    }
    // Cookie de session posé AVANT le premier chargement : sans lui, le serveur répond 401.
    await session.defaultSession.cookies.set({
      url: `${origin}/`,
      name: sessionCookieName(port),
      value: secret,
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'strict',
    });
    internalCookie = sessionCookieHeader(port, secret);
  } catch (err) {
    console.error('[desktop] Échec du démarrage :', err instanceof Error ? err.message : String(err));
    showError('DataBridge n’a pas pu démarrer son serveur local', err instanceof Error ? err.message : String(err));
    return;
  }
  allowedOrigin = origin;
  if (mainWindow && !mainWindow.isDestroyed()) {
    // Une redirection côté client peut interrompre le chargement initial : sans gravité.
    await mainWindow.loadURL(`${origin}/`).catch((err: unknown) => {
      console.warn('[desktop] Chargement initial :', err instanceof Error ? err.message : String(err));
    });
    void captureIfRequested();
  }
}

/* ------------------------------------------------------------------ */
/* Fermeture                                                           */
/* ------------------------------------------------------------------ */

/** Attend une promesse au plus `ms` millisecondes, sans jamais échouer. */
function bounded(p: Promise<unknown>, ms = 3000): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      () => {
        clearTimeout(t);
        resolve();
      },
    );
  });
}

async function requestQuit(opts: { confirm: boolean }): Promise<void> {
  if (phase !== 'running') return;
  phase = 'confirming';
  let active = 0;
  const origin = server?.running ? server.origin : allowedOrigin;
  if (opts.confirm && origin !== null && (server === null || server.running)) {
    const n = internalCookie === null ? null : await countActiveOperations(origin, internalCookie);
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    if (n === null || n > 0) {
      console.warn(`[desktop] Fermeture demandée avec ${n === null ? 'un nombre inconnu d’opérations en cours' : n === 1 ? '1 opération en cours' : `${n} opérations en cours`} : demande de confirmation.`);
      const options: Electron.MessageBoxOptions = {
        type: 'warning',
        title: APP_NAME,
        message:
          n === null
            ? 'Impossible de vérifier les opérations en cours.'
            : n === 1
              ? '1 opération est encore en cours.'
              : `${n} opérations sont encore en cours.`,
        detail:
          'Quitter arrête proprement les opérations en cours : les outils MongoDB sont arrêtés et une destination partiellement écrite est conservée en l’état et marquée « partielle » (jamais supprimée).\n\nQuitter quand même ?',
        buttons: ['Annuler', n === null ? 'Quitter' : 'Arrêter les opérations et quitter'],
        defaultId: 0,
        cancelId: 0,
      };
      const response = headless
        ? (console.warn('[desktop] Mode masqué : confirmation de fermeture acceptée automatiquement.'), 1)
        : (parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options)).response;
      if (response !== 1) {
        phase = 'running';
        relaunchOnQuit = false;
        return;
      }
      active = n ?? 0;
    }
  }
  phase = 'stopping';
  allowedOrigin = null;
  // La page locale est déchargée et ses connexions fermées : sinon les requêtes périodiques de
  // l'interface gardent des connexions keep-alive actives et l'arrêt de Next (server.close)
  // attendrait indéfiniment.
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (active > 0) {
      await bounded(mainWindow.loadURL(stoppingPage(active)));
    } else {
      mainWindow.hide();
      await bounded(mainWindow.loadURL('about:blank'));
    }
  }
  await bounded(session.defaultSession.closeAllConnections());
  if (server) {
    const exit = await server.stop();
    if (exit === null && server.running) console.error('[desktop] Le serveur local n’a pas pu être arrêté.');
    else if (exit !== null) console.warn(`[desktop] Serveur local arrêté (code de sortie ${exit.code}).`);
  }
  phase = 'stopped';
  // Fenêtre détruite directement (sans attendre la page) : une page bloquée n'empêche pas la sortie.
  if (mainWindow && !mainWindow.isDestroyed()) {
    saveWindowState(windowStateFile(), mainWindow);
    mainWindow.destroy();
  }
  if (relaunchOnQuit) app.relaunch();
  // Toujours différé : appelé de façon synchrone depuis `before-quit` (annulé par preventDefault),
  // un `app.quit()` imbriqué serait ignoré.
  setImmediate(() => app.quit());
}

/* ------------------------------------------------------------------ */
/* Cycle de vie                                                        */
/* ------------------------------------------------------------------ */

function registerLifecycle(): void {
  app.on('second-instance', () => focusWindow());

  app.on('before-quit', (e) => {
    if (phase === 'stopped') return;
    e.preventDefault();
    void requestQuit({ confirm: true });
  });

  app.on('window-all-closed', () => {
    void requestQuit({ confirm: false });
  });

  // SIGINT / SIGTERM : Electron les convertit en demande de fermeture (`before-quit` ci-dessus),
  // donc même confirmation si des opérations tournent.

  app.on('web-contents-created', (_e, wc) => {
    // Aucune vue intégrée, aucune fenêtre secondaire (la fenêtre principale est durcie à sa création).
    wc.on('will-attach-webview', (event) => event.preventDefault());
  });

  void app.whenReady().then(async () => {
    hardenSession(session.defaultSession, getOrigin);
    Menu.setApplicationMenu(
      buildMenu({
        isMac,
        devTools: !app.isPackaged,
        onOpenDataFolder: () => void shell.openPath(dataDir.dir),
        onRelaunch: () => {
          relaunchOnQuit = true;
          void requestQuit({ confirm: true });
        },
      }),
    );
    if (headless) app.dock?.hide();
  else if (isMac && !app.isPackaged) {
      try {
        app.dock?.setIcon(path.join(here, 'icon.png'));
      } catch {
        // icône absente : sans importance en développement
      }
    }
    app.on('activate', () => focusWindow());
    await start();
  });
}

if (isPrimaryInstance) registerLifecycle();
