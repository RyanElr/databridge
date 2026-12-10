import { z } from 'zod';
import { invalidateConnection, getProfileOr404 } from '@/server/engines/registry';
import { draftToProfile } from '@/server/engines/mongodb/uri';
import { ApiError, badRequest } from '@/server/http/apiErrors';
import type { ConnectionPatch } from '@/server/history/repositories/connections';
import { getRuntime } from '@/server/runtime';
import { getSecretManager, type SecretManager } from '@/server/secrets';
import type { ConnectionProfile, ConnectionProfileDTO, SecretStorage } from '@/server/types';
import { connectionDraftSchema, type ConnectionDraft, type ConnectionPatchInput } from '@/server/validation/connection';
import { idSchema, sourceDbNameSchema } from '@/server/validation/names';

/**
 * Logique des routes « connections ». Le mot de passe est reçu mais JAMAIS renvoyé :
 * les réponses sont des `ConnectionProfileDTO` (profil sans secret + `hasSecret`).
 * Aucune opération de ce module n'écrit dans MongoDB.
 */

export async function toDTO(profile: ConnectionProfile, secrets?: SecretManager): Promise<ConnectionProfileDTO> {
  const manager = secrets ?? (await getSecretManager());
  return { ...profile, hasSecret: await manager.has(profile) };
}

export async function listConnections(): Promise<ConnectionProfileDTO[]> {
  const secrets = await getSecretManager();
  const profiles = getRuntime().history().connections.list();
  return Promise.all(profiles.map((p) => toDTO(p, secrets)));
}

/** Crée un profil ; le mot de passe éventuel va dans le coffre choisi (jamais dans SQLite). */
export async function createConnection(draft: ConnectionDraft): Promise<ConnectionProfileDTO> {
  const { fields, password } = draftToProfile(draft);
  const secrets = await getSecretManager();
  const repo = getRuntime().history().connections;

  const keep = password !== undefined && fields.secretStorage !== 'none';
  const profile = repo.create({ ...fields, secretStorage: keep ? fields.secretStorage : 'none' });
  if (!keep) return toDTO(profile, secrets);

  try {
    const effective = await secrets.save(profile.id, password, fields.secretStorage as 'keyring' | 'session');
    const updated = effective === profile.secretStorage ? profile : repo.update(profile.id, { secretStorage: effective });
    return toDTO(updated ?? profile, secrets);
  } catch (err) {
    // Pas de profil orphelin annonçant un secret absent.
    repo.delete(profile.id);
    await secrets.forget(profile.id).catch(() => {});
    throw err;
  }
}

/** Opérations actives (en file, en cours, en annulation) qui utilisent cette connexion. */
function activeOperationsUsing(id: string): string[] {
  const registry = getRuntime().registry();
  return registry
    .list()
    .filter((op) => ['queued', 'running', 'cancelling'].includes(op.status))
    .filter((op) => op.sourceRef?.connectionId === id || op.destRef?.connectionId === id)
    .map((op) => op.id);
}

/**
 * PATCH d'un profil :
 * - forme historique : renommer, changer le stockage du mot de passe ;
 * - nouvelle adresse (URI ou champs séparés, mêmes validations qu'à la création) :
 *   refusée (409) si une opération active utilise la connexion ; clients du pool fermés ;
 *   `lastIdentity` / `lastTestedAt` remis à zéro (le serveur désigné a pu changer) ;
 *   mot de passe : celui de la requête (ou de l'URI collée) s'il est fourni ; sinon, si les
 *   hôtes, le schéma, TLS (activation ou fichier CA) ou le mécanisme d'authentification
 *   changent, l'ancien est OUBLIÉ (il ne part pas vers un autre serveur sans décision
 *   explicite) sauf `keepPassword: true` ; sinon il est conservé. Oublié aussi si la nouvelle
 *   adresse n'a plus d'utilisateur. La réponse indique `passwordCleared: true` s'il a été oublié.
 * Ne touche jamais à une base MongoDB.
 */
export async function patchConnection(id: string, patch: ConnectionPatchInput): Promise<ConnectionPatchResult> {
  const current = getProfileOr404(id);
  const secrets = await getSecretManager();
  const repo = getRuntime().history().connections;
  if (!('mode' in patch)) return patchMeta(current, patch, secrets);

  const busy = activeOperationsUsing(id);
  if (busy.length > 0) {
    throw new ApiError(409, 'CONNECTION_IN_USE', 'Cette connexion est utilisée par une opération en cours : son adresse ne peut pas être modifiée maintenant.', {
      opIds: busy,
    });
  }
  const { password: patchPassword, secretStorage: patchStorage, name: patchName, keepPassword, ...address } = patch;
  // Mêmes conversions et validations qu'à la création (URI analysée, options filtrées…).
  const { fields, password } = draftToProfile({
    ...address,
    name: patchName ?? current.name,
    secretStorage: patchStorage ?? current.secretStorage,
    ...(patchPassword !== undefined ? { password: patchPassword } : {}),
  } as ConnectionDraft);
  if (password !== undefined && fields.username === undefined) {
    throw badRequest('Un nom d’utilisateur est obligatoire avec un mot de passe.');
  }
  if (password !== undefined && patchStorage === 'none') {
    throw badRequest('Un mot de passe a été fourni mais secretStorage vaut « none » : choisir « keyring » ou « session ».');
  }

  // Stockage du mot de passe après la modification.
  let storage: SecretStorage = patchStorage ?? current.secretStorage;
  const hadSecret = current.secretStorage !== 'none' || (await secrets.has(current));
  let passwordCleared = false;
  if (fields.username === undefined) {
    if (hadSecret) await secrets.forget(id);
    passwordCleared = hadSecret;
    storage = 'none';
  } else if (password === undefined && keepPassword !== true && transportTargetChanged(current, fields)) {
    // Nouvelle cible (serveur, chiffrement, mécanisme) sans nouveau mot de passe : l'ancien est oublié.
    if (hadSecret) await secrets.forget(id);
    passwordCleared = hadSecret;
    storage = 'none';
  } else if (password !== undefined) {
    const requested: 'keyring' | 'session' = storage === 'none' ? 'keyring' : storage;
    // Aucune copie périmée dans l'autre magasin : oubli puis enregistrement.
    await secrets.forget(id);
    storage = await secrets.save(id, password, requested);
  } else if (patchStorage !== undefined && patchStorage !== current.secretStorage) {
    storage = await secrets.move(current, patchStorage);
  }

  const next: ConnectionPatch = {
    name: patchName ?? current.name,
    mode: fields.mode,
    scheme: fields.scheme,
    hosts: fields.hosts,
    uriWithoutPassword: fields.uriWithoutPassword,
    username: fields.username,
    authSource: fields.authSource,
    authMechanism: fields.authMechanism,
    tls: fields.tls,
    options: fields.options,
    secretStorage: storage,
    // Le serveur désigné a pu changer : identité et date du dernier test oubliées.
    lastIdentity: undefined,
    lastTestedAt: undefined,
  };
  const updated = repo.update(id, next);
  await invalidateConnection(id);
  return { ...(await toDTO(updated ?? current, secrets)), passwordCleared };
}

/** Réponse d'un PATCH d'adresse : profil + `passwordCleared` (mot de passe enregistré oublié). */
export type ConnectionPatchResult = ConnectionProfileDTO & { passwordCleared?: boolean };

function hostSet(hosts: readonly string[]): string {
  return [...new Set(hosts.map((h) => h.trim().toLowerCase()))].sort().join(',');
}

/**
 * Vrai si la modification change l'endroit ou la façon dont le mot de passe serait envoyé :
 * hôtes, schéma, TLS (activation ou fichier CA) ou mécanisme d'authentification.
 */
export function transportTargetChanged(
  current: Pick<ConnectionProfile, 'hosts' | 'scheme' | 'tls' | 'authMechanism'>,
  next: Pick<ConnectionProfile, 'hosts' | 'scheme' | 'tls' | 'authMechanism'>,
): boolean {
  return (
    hostSet(current.hosts) !== hostSet(next.hosts) ||
    current.scheme !== next.scheme ||
    current.tls.enabled !== next.tls.enabled ||
    (current.tls.caFile ?? null) !== (next.tls.caFile ?? null) ||
    (current.authMechanism ?? 'DEFAULT').toUpperCase() !== (next.authMechanism ?? 'DEFAULT').toUpperCase()
  );
}

async function patchMeta(
  current: ConnectionProfile,
  patch: { name?: string; secretStorage?: SecretStorage },
  secrets: SecretManager,
): Promise<ConnectionProfileDTO> {
  const repo = getRuntime().history().connections;
  const next: { name?: string; secretStorage?: SecretStorage } = {};
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.secretStorage !== undefined && patch.secretStorage !== current.secretStorage) {
    next.secretStorage = await secrets.move(current, patch.secretStorage);
    await invalidateConnection(current.id);
  }
  const updated = Object.keys(next).length > 0 ? repo.update(current.id, next) : current;
  return toDTO(updated ?? current, secrets);
}

/** Supprime le profil et son secret. Ne touche JAMAIS à la base MongoDB. */
export async function deleteConnection(id: string): Promise<{ id: string; deleted: true }> {
  getProfileOr404(id);
  const secrets = await getSecretManager();
  await invalidateConnection(id);
  await secrets.forget(id);
  getRuntime().history().connections.delete(id);
  return { id, deleted: true };
}

export async function putSecret(
  id: string,
  password: string,
  storage: 'keyring' | 'session',
): Promise<ConnectionProfileDTO> {
  const current = getProfileOr404(id);
  if (!current.username) throw badRequest('Cette connexion n’a pas de nom d’utilisateur : aucun mot de passe à enregistrer.');
  const secrets = await getSecretManager();
  const effective = await secrets.save(id, password, storage);
  await invalidateConnection(id);
  const updated =
    effective === current.secretStorage ? current : getRuntime().history().connections.update(id, { secretStorage: effective });
  return toDTO(updated ?? current, secrets);
}

export async function deleteSecret(id: string): Promise<ConnectionProfileDTO> {
  const current = getProfileOr404(id);
  const secrets = await getSecretManager();
  await secrets.forget(id);
  await invalidateConnection(id);
  const updated =
    current.secretStorage === 'none' ? current : getRuntime().history().connections.update(id, { secretStorage: 'none' });
  return toDTO(updated ?? current, secrets);
}

/* ------------------------------------------------------------------ */
/* Schémas propres aux routes                                          */
/* ------------------------------------------------------------------ */

/** Test d'un brouillon : le nom n'est pas obligatoire (valeur par défaut « Brouillon »). */
export const draftTestSchema = z.preprocess((v) => {
  if (v && typeof v === 'object' && !Array.isArray(v) && (v as { name?: unknown }).name === undefined) {
    return { ...(v as Record<string, unknown>), name: 'Brouillon' };
  }
  return v;
}, connectionDraftSchema);

/** Test d'une connexion enregistrée : base facultative pour vérifier les droits. */
export const savedTestSchema = z
  .object({ db: sourceDbNameSchema.optional() })
  .strict()
  .optional();

/** Segment d'URL : décodé une fois s'il est encore percent-encodé (selon la version de Next). */
function decodeSegment(v: unknown): unknown {
  if (typeof v !== 'string' || !/%[0-9A-Fa-f]{2}/.test(v)) return v;
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

export const databaseParamsSchema = z.object({
  id: idSchema,
  db: z.preprocess(decodeSegment, sourceDbNameSchema),
});
