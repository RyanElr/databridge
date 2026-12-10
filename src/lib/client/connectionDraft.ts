/**
 * Logique pure du formulaire de connexion (testable sans navigateur) :
 * valeurs saisies -> brouillon conforme à `connectionDraftSchema` (POST /api/connections
 * et /api/connections/test), et problèmes de validation de l'API -> champs du formulaire.
 */
import type { ConnectionDraftInput } from '@/server/validation/connection';
import type { SecretStorage } from '@/server/types';
import type { FieldIssue } from './api';

export const AUTH_MECHANISM_OPTIONS = [
  'DEFAULT',
  'SCRAM-SHA-256',
  'SCRAM-SHA-1',
  'MONGODB-X509',
  'MONGODB-AWS',
  'MONGODB-OIDC',
  'PLAIN',
  'GSSAPI',
] as const;
export type AuthMechanismOption = (typeof AUTH_MECHANISM_OPTIONS)[number];

export interface ConnectionFormValues {
  name: string;
  mode: 'uri' | 'fields';
  uri: string;
  scheme: 'mongodb' | 'mongodb+srv';
  /** Un hôte par ligne (ou séparés par des virgules). */
  hosts: string;
  username: string;
  password: string;
  authSource: string;
  authMechanism: AuthMechanismOption;
  tlsEnabled: boolean;
  caFile: string;
  /** `clé=valeur`, une par ligne (ou séparées par `&`). */
  options: string;
  /** Case « Save password in OS keychain ». */
  savePassword: boolean;
}

export type FormField =
  | 'name'
  | 'uri'
  | 'hosts'
  | 'username'
  | 'password'
  | 'authSource'
  | 'authMechanism'
  | 'caFile'
  | 'options';

export type FieldErrors = Partial<Record<FormField, string>>;

export function emptyConnectionForm(): ConnectionFormValues {
  return {
    name: '',
    mode: 'uri',
    uri: '',
    scheme: 'mongodb',
    hosts: '',
    username: '',
    password: '',
    authSource: '',
    authMechanism: 'DEFAULT',
    tlsEnabled: false,
    caFile: '',
    options: '',
    savePassword: false,
  };
}

/** Vrai si l'URI contient un mot de passe (`scheme://user:pass@…`). */
export function uriHasPassword(uri: string): boolean {
  const m = /^mongodb(?:\+srv)?:\/\/([^/?#]*)@/i.exec(uri.trim());
  if (!m) return false;
  const userInfo = m[1] ?? '';
  const colon = userInfo.indexOf(':');
  return colon !== -1 && colon < userInfo.length - 1;
}

export function parseHosts(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
}

export function parseOptions(text: string): { options: Record<string, string>; error: string | null } {
  const options: Record<string, string> = {};
  const parts = text
    .split(/[\n&]/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { options, error: `Option invalide « ${part} ». Utiliser la forme key=value.` };
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(key)) return { options, error: `Nom d’option invalide « ${key} ».` };
    if (key in options) return { options, error: `L’option « ${key} » est définie deux fois.` };
    options[key] = value;
  }
  return { options, error: null };
}

/** Un mot de passe sera-t-il transmis avec ce brouillon ? */
export function draftHasPassword(values: ConnectionFormValues): boolean {
  if (values.password.length > 0) return true;
  return values.mode === 'uri' && uriHasPassword(values.uri);
}

/**
 * Mode de conservation du mot de passe :
 * - aucun mot de passe : `none` ;
 * - case cochée et coffre de l'OS disponible : `keyring` ;
 * - sinon : `session` (en mémoire jusqu'à l'arrêt de l'application).
 */
export function resolveSecretStorage(values: ConnectionFormValues, keyringAvailable: boolean): SecretStorage {
  if (!draftHasPassword(values)) return 'none';
  return values.savePassword && keyringAvailable ? 'keyring' : 'session';
}

/** Valeurs saisies -> brouillon d'API. Les contrôles complets restent faits par le serveur (Zod). */
export function buildConnectionDraft(
  values: ConnectionFormValues,
  keyringAvailable: boolean,
): { draft: ConnectionDraftInput | null; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const name = values.name.trim();
  if (name.length === 0) errors.name = 'Le nom est obligatoire.';
  else if (name.length > 100) errors.name = '100 caractères au maximum.';

  const secretStorage = resolveSecretStorage(values, keyringAvailable);
  const password = values.password.length > 0 ? values.password : undefined;
  const caFile = values.caFile.trim();

  if (values.mode === 'uri') {
    const uri = values.uri.trim();
    if (uri.length === 0) errors.uri = 'La chaîne de connexion est obligatoire.';
    else if (!/^mongodb(\+srv)?:\/\//i.test(uri)) errors.uri = 'Doit commencer par mongodb:// ou mongodb+srv://.';
    if (Object.keys(errors).length > 0) return { draft: null, errors };
    return {
      draft: {
        mode: 'uri',
        name,
        uri,
        secretStorage,
        ...(password !== undefined ? { password } : {}),
        ...(caFile ? { tlsCaFile: caFile } : {}),
      },
      errors,
    };
  }

  const hosts = parseHosts(values.hosts);
  if (hosts.length === 0) errors.hosts = 'Au moins un hôte est obligatoire.';
  else if (values.scheme === 'mongodb+srv' && hosts.length !== 1) errors.hosts = 'mongodb+srv n’accepte qu’un seul nom d’hôte.';
  else if (values.scheme === 'mongodb+srv' && /:\d+$/.test(hosts[0] ?? '')) errors.hosts = 'Avec mongodb+srv, le nom d’hôte n’a pas de port.';

  const username = values.username.trim();
  if (password !== undefined && username.length === 0) errors.username = 'Un nom d’utilisateur est obligatoire avec un mot de passe.';

  const { options, error: optionsError } = parseOptions(values.options);
  if (optionsError) errors.options = optionsError;

  if (Object.keys(errors).length > 0) return { draft: null, errors };

  const authSource = values.authSource.trim();
  return {
    draft: {
      mode: 'fields',
      name,
      scheme: values.scheme,
      hosts,
      secretStorage,
      tls: { enabled: values.tlsEnabled, ...(values.tlsEnabled && caFile ? { caFile } : {}) },
      options,
      ...(username ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(authSource ? { authSource } : {}),
      ...(values.authMechanism !== 'DEFAULT' ? { authMechanism: values.authMechanism } : {}),
    },
    errors,
  };
}

const ISSUE_FIELDS: Record<string, FormField> = {
  name: 'name',
  uri: 'uri',
  hosts: 'hosts',
  username: 'username',
  password: 'password',
  authSource: 'authSource',
  authMechanism: 'authMechanism',
  tlsCaFile: 'caFile',
  tls: 'caFile',
  options: 'options',
};

/** Répartit les problèmes renvoyés par l'API entre les champs et un message général. */
export function mapIssuesToFields(issues: FieldIssue[]): { fields: FieldErrors; general: string[] } {
  const fields: FieldErrors = {};
  const general: string[] = [];
  for (const issue of issues) {
    const head = issue.path.split('.')[0] ?? '';
    const field = ISSUE_FIELDS[head];
    if (field) fields[field] ??= issue.message;
    else general.push(issue.message);
  }
  return { fields, general };
}
