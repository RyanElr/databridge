/**
 * Client des routes de connexions (ARCHITECTURE E) : `/api/connections/**`.
 * Les formes de réponse sont normalisées ici, en un seul endroit, pour que les composants
 * ne dépendent que des types partagés (`ConnectionProfileDTO`, `DatabaseSummary`, `CollectionSummary`).
 */
import type {
  CollectionSummary,
  ConnectionProfileDTO,
  DatabaseSummary,
  PrivilegeCheck,
  ServerIdentity,
  ServerInfo,
} from '@/server/types';
import type { ConnectionDraftInput } from '@/server/validation/connection';
import { api, type RequestOptions } from './api';

export type { ConnectionDraftInput };

/**
 * Corps du PATCH : renommage / stockage du mot de passe, ou nouvelle adresse complète
 * (même forme qu'un brouillon de création, `mode` présent ; `secretStorage` facultatif).
 */
export type ConnectionPatchInput =
  | { name?: string; secretStorage?: ConnectionProfileDTO['secretStorage'] }
  | (ConnectionDraftInput & { keepPassword?: boolean });

/**
 * Réponse du PATCH : profil, et `passwordCleared: true` si le mot de passe enregistré a été
 * oublié (hôtes, schéma, TLS ou mécanisme modifiés sans nouveau mot de passe ni `keepPassword`).
 */
export type ConnectionPatchResult = ConnectionProfileDTO & { passwordCleared?: boolean };

/**
 * Résultat d'un test de connexion, normalisé depuis la réponse de l'API
 * (`{ success: true, latencyMs, serverInfo, identity, privileges, warnings }` ou
 * `{ success: false, error: { code, message, hint?, detail? } }`). Un échec de connexion
 * est un résultat (HTTP 200), pas une erreur d'API.
 */
export type ConnectionTestResult =
  | {
      ok: true;
      latencyMs?: number;
      serverInfo?: ServerInfo;
      identity?: ServerIdentity;
      privileges?: PrivilegeCheck[];
      warnings: string[];
    }
  | { ok: false; code?: string; message: string; hint?: string; detail?: string };

export function normalizeTestResult(payload: unknown): ConnectionTestResult {
  const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  if (p.success === false) {
    const e = (p.error && typeof p.error === 'object' ? p.error : {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
    const code = str(e.code);
    const hint = str(e.hint);
    const detail = str(e.detail);
    return {
      ok: false,
      message: str(e.message) ?? 'Le serveur n’a pas pu être joint.',
      ...(code ? { code } : {}),
      ...(hint ? { hint } : {}),
      ...(detail ? { detail } : {}),
    };
  }
  return {
    ok: true,
    ...(typeof p.latencyMs === 'number' ? { latencyMs: p.latencyMs } : {}),
    ...(p.serverInfo && typeof p.serverInfo === 'object' ? { serverInfo: p.serverInfo as ServerInfo } : {}),
    ...(p.identity && typeof p.identity === 'object' ? { identity: p.identity as ServerIdentity } : {}),
    ...(Array.isArray(p.privileges) ? { privileges: p.privileges as PrivilegeCheck[] } : {}),
    warnings: Array.isArray(p.warnings) ? p.warnings.filter((w): w is string => typeof w === 'string') : [],
  };
}

function unwrapList<T>(payload: unknown, keys: string[]): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    for (const k of keys) {
      const v = (payload as Record<string, unknown>)[k];
      if (Array.isArray(v)) return v as T[];
    }
  }
  return [];
}

function unwrapOne<T>(payload: unknown, keys: string[]): T {
  if (payload && typeof payload === 'object') {
    for (const k of keys) {
      const v = (payload as Record<string, unknown>)[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as T;
    }
  }
  return payload as T;
}

const enc = encodeURIComponent;

export const connectionsApi = {
  async list(opts?: RequestOptions): Promise<ConnectionProfileDTO[]> {
    return unwrapList<ConnectionProfileDTO>(await api.get<unknown>('/api/connections', opts), ['connections', 'items']);
  },
  async get(id: string, opts?: RequestOptions): Promise<ConnectionProfileDTO> {
    return unwrapOne<ConnectionProfileDTO>(await api.get<unknown>(`/api/connections/${enc(id)}`, opts), ['connection']);
  },
  async create(draft: ConnectionDraftInput, opts?: RequestOptions): Promise<ConnectionProfileDTO> {
    return unwrapOne<ConnectionProfileDTO>(await api.post<unknown>('/api/connections', draft, opts), ['connection']);
  },
  async update(id: string, patch: ConnectionPatchInput, opts?: RequestOptions): Promise<ConnectionPatchResult> {
    return unwrapOne<ConnectionPatchResult>(await api.patch<unknown>(`/api/connections/${enc(id)}`, patch, opts), ['connection']);
  },
  remove(id: string, opts?: RequestOptions): Promise<unknown> {
    return api.del<unknown>(`/api/connections/${enc(id)}`, undefined, opts);
  },
  setSecret(id: string, body: { password: string; secretStorage: 'keyring' | 'session' }, opts?: RequestOptions) {
    return api.put<unknown>(`/api/connections/${enc(id)}/secret`, body, opts);
  },
  forgetSecret(id: string, opts?: RequestOptions) {
    return api.del<unknown>(`/api/connections/${enc(id)}/secret`, undefined, opts);
  },
  async testDraft(draft: ConnectionDraftInput, opts?: RequestOptions): Promise<ConnectionTestResult> {
    return normalizeTestResult(await api.post<unknown>('/api/connections/test', draft, opts));
  },
  /** `db` facultatif : vérifie aussi les droits de lecture / écriture sur cette base. */
  async test(id: string, db?: string, opts?: RequestOptions): Promise<ConnectionTestResult> {
    return normalizeTestResult(await api.post<unknown>(`/api/connections/${enc(id)}/test`, db ? { db } : {}, opts));
  },
  async databases(id: string, opts?: RequestOptions): Promise<DatabaseSummary[]> {
    return unwrapList<DatabaseSummary>(await api.get<unknown>(`/api/connections/${enc(id)}/databases`, opts), ['databases', 'items']);
  },
  async collections(id: string, db: string, opts?: RequestOptions): Promise<CollectionSummary[]> {
    return unwrapList<CollectionSummary>(
      await api.get<unknown>(`/api/connections/${enc(id)}/databases/${enc(db)}/collections`, opts),
      ['collections', 'items'],
    );
  },
};

/** Libellé d'adresse d'un profil, sans jamais afficher de secret. */
export function connectionAddress(c: Pick<ConnectionProfileDTO, 'scheme' | 'hosts'>): string {
  const hosts = c.hosts.length > 0 ? c.hosts.join(', ') : '—';
  return `${c.scheme}://${hosts}`;
}
