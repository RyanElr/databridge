import type { EngineKind, ServerIdentity } from './engine';

/** Mode de saisie d'une connexion. */
export type ConnectionMode = 'uri' | 'fields';
export type MongoScheme = 'mongodb' | 'mongodb+srv';
/** Où le mot de passe est conservé. `none` : aucun mot de passe (ou non mémorisé). */
export type SecretStorage = 'keyring' | 'session' | 'none';

export interface ConnectionTls {
  enabled: boolean;
  /** Chemin absolu d'un fichier CA (PEM). */
  caFile?: string;
  /** Les certificats invalides ne sont jamais acceptés : seule la valeur `false` est représentable. */
  allowInvalid?: false;
}

/** Profil de connexion stocké en base. Ne contient JAMAIS de secret. */
export interface ConnectionProfile {
  id: string;
  name: string;
  engine: EngineKind;
  mode: ConnectionMode;
  /** URI sans mot de passe (le dépôt refuse toute URI contenant encore un mot de passe). */
  uriWithoutPassword?: string;
  scheme: MongoScheme;
  /** `hôte:port` (ou seulement `hôte` pour mongodb+srv). */
  hosts: string[];
  username?: string;
  authSource?: string;
  authMechanism?: string;
  tls: ConnectionTls;
  /** Options d'URI non sensibles (clé -> valeur). */
  options: Record<string, string>;
  secretStorage: SecretStorage;
  lastIdentity?: ServerIdentity;
  /** ISO 8601 du dernier test réussi. */
  lastTestedAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** Secret de connexion : côté serveur uniquement, jamais sérialisé ni journalisé. */
export interface ConnectionSecret {
  password: string;
}

/** Profil renvoyé au client. */
export type ConnectionProfileDTO = ConnectionProfile & { hasSecret: boolean };
