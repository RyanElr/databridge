import net from 'node:net';

/** Adresse d'écoute imposée (bouclage uniquement, cf. ARCHITECTURE E.4). */
export const HOST = '127.0.0.1';
export const DEFAULT_PORT = 4477;

/** Vrai si le port est libre sur 127.0.0.1. */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen({ host: HOST, port, exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

/** Port libre attribué par le système sur 127.0.0.1. */
export function randomFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen({ host: HOST, port: 0, exclusive: true }, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error('Aucun port libre.'))));
    });
  });
}

export function parsePort(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
}

/**
 * Port du serveur local : `DATABRIDGE_PORT` s'il est fourni (erreur s'il est occupé),
 * sinon 4477 s'il est libre, sinon un port libre quelconque.
 */
export async function choosePort(env: Record<string, string | undefined> = process.env): Promise<number> {
  const raw = env.DATABRIDGE_PORT;
  if (raw !== undefined && raw !== '') {
    const forced = parsePort(raw);
    if (forced === null) throw new Error(`DATABRIDGE_PORT invalide : ${raw}`);
    if (!(await isPortFree(forced))) throw new Error(`Le port ${forced} (DATABRIDGE_PORT) est déjà utilisé.`);
    return forced;
  }
  if (await isPortFree(DEFAULT_PORT)) return DEFAULT_PORT;
  return randomFreePort();
}

export function localOrigin(port: number): string {
  return `http://${HOST}:${port}`;
}

/** GET JSON borné dans le temps ; `null` en cas d'échec réseau, de statut ≠ 2xx ou de JSON invalide. */
export async function getJson(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<unknown> {
  try {
    const res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

/** Vrai si un serveur DataBridge répond sur ce port (`/api/health`). */
export async function isDataBridgeServer(port: number, timeoutMs = 1500): Promise<boolean> {
  const body = await getJson(`${localOrigin(port)}/api/health`, timeoutMs);
  return isHealthPayload(body);
}

/**
 * Réponse de `/api/health` : `{ ok: true, data: { status } }`. Sans cookie de session, le
 * serveur ne renvoie que le statut (aucune autre information).
 */
export function isHealthPayload(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as { ok?: unknown; data?: { status?: unknown } };
  return b.ok === true && typeof b.data === 'object' && b.data !== null && typeof b.data.status === 'string';
}

/** Nom du cookie de session, propre au port (même règle que `src/server/security/sessionAuth.ts`). */
export function sessionCookieName(port: number): string {
  return `dbx_session_${port}`;
}

/** En-tête `Cookie` des appels internes du processus principal. */
export function sessionCookieHeader(port: number, secret: string): string {
  return `${sessionCookieName(port)}=${secret}`;
}
