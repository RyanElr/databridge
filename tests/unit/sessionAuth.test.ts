import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { proxy } from '@/proxy';
import {
  announceSignInLink,
  consumeBootstrapToken,
  displayOrigin,
  getSessionSecret,
  hasValidSession,
  readCookie,
  resetSessionForTests,
  sessionCookieName,
  sessionSetCookie,
  signInUrl,
} from '@/server/security/sessionAuth';

const PORT = 4999; // cf. tests/setup/isolateDataDir.ts
const HOST = `127.0.0.1:${PORT}`;
const ORIGIN = `http://${HOST}`;

function bootstrapToken(): string {
  const url = signInUrl(ORIGIN);
  if (url === null) throw new Error('no bootstrap');
  return new URL(url).searchParams.get('k') as string;
}

function request(path: string, headers: Record<string, string> = {}, method = 'GET'): NextRequest {
  return new NextRequest(`${ORIGIN}${path}`, { method, headers: { host: HOST, ...headers } });
}

const cookie = () => `${sessionCookieName(PORT)}=${getSessionSecret()}`;

let out: string[];
beforeEach(() => {
  resetSessionForTests({});
  out = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
});
afterEach(() => {
  resetSessionForTests();
});

describe('sessionAuth : secret et cookie', () => {
  it('secret aléatoire de 32 octets, ou celui fourni par l’environnement (bureau)', () => {
    expect(getSessionSecret()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const provided = 'A'.repeat(43);
    resetSessionForTests({ DATABRIDGE_SESSION_SECRET: provided, DATABRIDGE_DESKTOP: '1' });
    expect(getSessionSecret()).toBe(provided);
    expect(signInUrl(ORIGIN)).toBeNull();
    // Valeur trop courte : ignorée, secret aléatoire.
    resetSessionForTests({ DATABRIDGE_SESSION_SECRET: 'court' });
    expect(getSessionSecret()).not.toBe('court');
  });

  it('cookie HttpOnly, SameSite=Strict, Path=/, propre au port, sans durée', () => {
    const header = sessionSetCookie(PORT);
    expect(header).toBe(`dbx_session_4999=${getSessionSecret()}; Path=/; HttpOnly; SameSite=Strict`);
    expect(header).not.toMatch(/Max-Age|Expires/i);
  });

  it('lecture du cookie et comparaison', () => {
    expect(readCookie('a=1; dbx_session_4999=xyz; b=2', 'dbx_session_4999')).toBe('xyz');
    expect(readCookie(null, 'x')).toBeNull();
    expect(hasValidSession(cookie(), PORT)).toBe(true);
    expect(hasValidSession(cookie(), 4477)).toBe(false);
    expect(hasValidSession(`${sessionCookieName(PORT)}=autre`, PORT)).toBe(false);
    expect(hasValidSession(undefined, PORT)).toBe(false);
  });

  it('jeton d’amorçage à usage unique, remplacé après usage', () => {
    const k = bootstrapToken();
    expect(consumeBootstrapToken('faux')).toBe(false);
    expect(consumeBootstrapToken(null)).toBe(false);
    expect(consumeBootstrapToken(k)).toBe(true);
    expect(consumeBootstrapToken(k)).toBe(false);
    expect(bootstrapToken()).not.toBe(k);
  });

  it('lien affiché dans le terminal, limité à un affichage toutes les 10 s', () => {
    const lines: string[] = [];
    const write = (l: string) => lines.push(l);
    expect(announceSignInLink(ORIGIN, { now: 1_000_000, write })).toBe(true);
    expect(announceSignInLink(ORIGIN, { now: 1_005_000, write })).toBe(false);
    expect(announceSignInLink(ORIGIN, { now: 1_011_000, write })).toBe(true);
    expect(lines.join('\n')).toContain(`${ORIGIN}/auth?k=${bootstrapToken()}`);
    expect(lines.join('\n')).not.toContain(getSessionSecret());
    expect(displayOrigin(PORT, '127.0.0.1')).toBe(ORIGIN);
    expect(displayOrigin(PORT, '::1')).toBe(`http://[::1]:${PORT}`);
  });
});

describe('proxy : session exigée sur toute requête', () => {
  it('sans cookie : 401 sur les pages (page sobre sans jeton), l’API et les fichiers statiques', async () => {
    for (const path of ['/', '/connections', '/_next/static/chunks/main.js', '/icon.svg', '/api/connections', '/api/settings']) {
      const res = proxy(request(path));
      expect(res.status, path).toBe(401);
      const text = await res.text();
      expect(text).not.toContain(getSessionSecret());
      expect(text).not.toContain(bootstrapToken());
      expect(text).not.toContain('dbx-csrf');
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    const api = proxy(request('/api/operations'));
    expect(((await api.json()) as { error: { code: string } }).error.code).toBe('UNAUTHENTICATED');
    const page = proxy(request('/'));
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await page.text()).toContain('lien de connexion à usage unique affiché dans le terminal');
  });

  it('une page sans cookie réaffiche le lien dans le terminal (sortie standard)', () => {
    proxy(request('/'));
    expect(out.join('')).toContain(`/auth?k=${bootstrapToken()}`);
  });

  it('avec le cookie : la requête continue (en-têtes de sécurité, CSP à nonce)', () => {
    const res = proxy(request('/', { cookie: cookie() }));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
    expect(res.headers.get('content-security-policy')).toContain('nonce-');
  });

  it('/api/health passe sans cookie (statut minimal, décidé par la route)', () => {
    expect(proxy(request('/api/health')).headers.get('x-middleware-next')).toBe('1');
  });

  it('le contrôle du Host reste prioritaire (421)', () => {
    expect(proxy(new NextRequest(`${ORIGIN}/`, { headers: { host: 'evil.test:4999', cookie: cookie() } })).status).toBe(421);
    expect(proxy(new NextRequest(`${ORIGIN}/auth?k=${bootstrapToken()}`, { headers: { host: 'evil.test:4999' } })).status).toBe(421);
  });

  it('/auth?k=<jeton> : cookie posé, 303 vers / (sans k), lien consommé', async () => {
    const k = bootstrapToken();
    const res = proxy(request(`/auth?k=${k}`));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/`);
    expect(res.headers.get('location')).not.toContain('k=');
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${sessionCookieName(PORT)}=${getSessionSecret()}`);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Path=\//);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');

    // Réutilisation : refusée, aucun cookie.
    const again = proxy(request(`/auth?k=${k}`));
    expect(again.status).toBe(401);
    expect(again.headers.get('set-cookie')).toBeNull();
    expect(await again.text()).toContain('Ce lien de connexion est invalide ou a déjà été utilisé.');
  });

  it('/auth : mauvais jeton -> 401 ; méthode autre que GET -> 405 ; déjà connecté -> 303 sans cookie', () => {
    expect(proxy(request('/auth?k=faux')).status).toBe(401);
    expect(proxy(request('/auth')).status).toBe(401);
    expect(proxy(request(`/auth?k=${bootstrapToken()}`, {}, 'POST')).status).toBe(405);
    const res = proxy(request('/auth?k=ancien', { cookie: cookie() }));
    expect(res.status).toBe(303);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('application de bureau : aucun lien d’amorçage, page 401 adaptée', async () => {
    resetSessionForTests({ DATABRIDGE_SESSION_SECRET: 'B'.repeat(43), DATABRIDGE_DESKTOP: '1' });
    const res = proxy(request('/'));
    expect(res.status).toBe(401);
    expect(await res.text()).toContain('fenêtre de l’application de bureau');
    expect(proxy(request('/auth?k=x')).status).toBe(401);
    expect(out.join('')).not.toContain('/auth?k=');
    expect(proxy(request('/', { cookie: `dbx_session_4999=${'B'.repeat(43)}` })).status).toBe(200);
  });
});
