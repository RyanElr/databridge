import { z } from 'zod';
import { idSchema, sourceDbNameSchema } from './names';

/**
 * Schémas des connexions. Le mot de passe (`password`) est reçu ici mais n'est jamais
 * renvoyé, journalisé ni stocké dans SQLite (cf. ARCHITECTURE C et E).
 */

export const AUTH_MECHANISMS = [
  'DEFAULT',
  'SCRAM-SHA-256',
  'SCRAM-SHA-1',
  'MONGODB-X509',
  'MONGODB-AWS',
  'MONGODB-OIDC',
  'PLAIN',
  'GSSAPI',
] as const;

/** Options d'URI refusées : sensibles (secrets) ou affaiblissant TLS. */
const FORBIDDEN_OPTION_PATTERN =
  /password|secret|token|credential|authMechanismProperties|tlsInsecure|tlsAllowInvalid|sslAllowInvalid|tlsDisableOCSP/i;

 
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export const connectionNameSchema = z
  .string()
  .trim()
  .min(1, 'Le nom est obligatoire.')
  .max(100, '100 caractères au maximum.')
  .refine((v) => !CONTROL_CHARS.test(v), 'Caractères de contrôle interdits.');

export const mongoUriSchema = z
  .string()
  .min(12, 'URI trop courte.')
  .max(8192, 'URI trop longue.')
  .refine((v) => /^mongodb(\+srv)?:\/\//i.test(v), 'L’URI doit commencer par mongodb:// ou mongodb+srv://.')
  .refine((v) => !CONTROL_CHARS.test(v), 'Caractères de contrôle interdits dans l’URI.');

/** `hôte`, `hôte:port`, `[ipv6]` ou `[ipv6]:port`. */
export const hostSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(
    /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?::(?:[1-9]\d{0,4}))?$/,
    'Hôte invalide (attendu : hôte ou hôte:port).',
  )
  .refine((v) => {
    const m = /:(\d+)$/.exec(v);
    return !m || Number(m[1]) <= 65535;
  }, 'Port invalide.');

export const passwordSchema = z
  .string()
  .min(1, 'Mot de passe vide.')
  .max(1024, 'Mot de passe trop long.');

export const tlsSchema = z
  .object({
    enabled: z.boolean(),
    caFile: z
      .string()
      .min(1)
      .max(4096)
      .refine((v) => !CONTROL_CHARS.test(v), 'Chemin invalide.')
      .optional(),
    allowInvalid: z.literal(false).optional(),
  })
  .strict();

export const uriOptionsSchema = z
  .record(
    z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9]{0,63}$/, 'Nom d’option invalide.')
      .refine((k) => !FORBIDDEN_OPTION_PATTERN.test(k), 'Option interdite (sensible ou non sécurisée).'),
    z.string().max(1024).refine((v) => !CONTROL_CHARS.test(v), 'Valeur invalide.'),
  )
  .refine((o) => Object.keys(o).length <= 50, '50 options au maximum.');

export const secretStorageSchema = z.enum(['keyring', 'session', 'none']);

const commonFields = {
  name: connectionNameSchema,
  password: passwordSchema.optional(),
  secretStorage: secretStorageSchema.default('keyring'),
};

/** Adresse en mode URI (création, test et PATCH partagent ces règles). */
const uriAddressShape = {
  mode: z.literal('uri'),
  uri: mongoUriSchema,
  /** TLS : un fichier CA peut compléter une URI. */
  tlsCaFile: tlsSchema.shape.caFile,
};

/** Adresse en champs séparés. */
const fieldsAddressShape = {
  mode: z.literal('fields'),
  scheme: z.enum(['mongodb', 'mongodb+srv']),
  hosts: z.array(hostSchema).min(1, 'Au moins un hôte est obligatoire.').max(50),
  username: z.string().min(1).max(512).optional(),
  authSource: z.union([z.literal('admin'), z.literal('$external'), sourceDbNameSchema]).optional(),
  authMechanism: z.enum(AUTH_MECHANISMS).optional(),
  tls: tlsSchema,
  options: uriOptionsSchema.default({}),
};

/** Règles croisées du mode « champs » (création, test et PATCH). */
function refineFieldsAddress(
  v: { scheme: 'mongodb' | 'mongodb+srv'; hosts: string[]; username?: string; password?: string },
  ctx: z.RefinementCtx,
): void {
  if (v.scheme === 'mongodb+srv') {
    if (v.hosts.length !== 1) {
      ctx.addIssue({ code: 'custom', path: ['hosts'], message: 'mongodb+srv : un seul hôte exactement.' });
    } else if (/:\d+$/.test(v.hosts[0] ?? '')) {
      ctx.addIssue({ code: 'custom', path: ['hosts'], message: 'mongodb+srv : aucun port autorisé.' });
    }
  }
  if (v.password !== undefined && v.username === undefined) {
    ctx.addIssue({ code: 'custom', path: ['username'], message: 'Un nom d’utilisateur est obligatoire avec un mot de passe.' });
  }
}

const uriDraftSchema = z.object({ ...commonFields, ...uriAddressShape }).strict();

const fieldsDraftSchema = z
  .object({ ...commonFields, ...fieldsAddressShape })
  .strict()
  .superRefine(refineFieldsAddress);

/** Brouillon de connexion (création ou test sans enregistrement). */
export const connectionDraftSchema = z.discriminatedUnion('mode', [uriDraftSchema, fieldsDraftSchema]);
export type ConnectionDraftInput = z.input<typeof connectionDraftSchema>;
export type ConnectionDraft = z.output<typeof connectionDraftSchema>;

/* ------------------------------------------------------------------ */
/* PATCH /api/connections/[id]                                         */
/* ------------------------------------------------------------------ */

const patchCommon = {
  name: connectionNameSchema.optional(),
  secretStorage: secretStorageSchema.optional(),
  /** Nouveau mot de passe, uniquement avec un changement d'adresse (sinon PUT …/secret). */
  password: passwordSchema.optional(),
  /**
   * Conserver le mot de passe enregistré alors que les hôtes, le schéma, TLS ou le mécanisme
   * d'authentification changent (sinon il est oublié : il ne doit pas partir vers un autre
   * serveur sans décision explicite). Sans effet si `password` est fourni.
   */
  keepPassword: z.boolean().optional(),
};

/** Sans `mode` : renommer et/ou changer le stockage du mot de passe (forme historique). */
const patchMetaSchema = z
  .object({ name: patchCommon.name, secretStorage: patchCommon.secretStorage })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Aucune modification demandée.');

/** Avec `mode` : nouvelle adresse complète, validée exactement comme à la création. */
const patchUriSchema = z.object({ ...patchCommon, ...uriAddressShape }).strict();
const patchFieldsSchema = z
  .object({ ...patchCommon, ...fieldsAddressShape })
  .strict()
  .superRefine(refineFieldsAddress);

export type ConnectionAddressPatch = z.output<typeof patchUriSchema> | z.output<typeof patchFieldsSchema>;
export type ConnectionPatchInput = z.output<typeof patchMetaSchema> | ConnectionAddressPatch;

/**
 * PATCH /api/connections/[id] :
 * - forme historique `{ name?, secretStorage? }` (inchangée) ;
 * - ou nouvelle adresse : `{ mode: 'uri', uri, tlsCaFile? }` ou
 *   `{ mode: 'fields', scheme, hosts, username?, authSource?, authMechanism?, tls, options? }`,
 *   avec en option `name`, `secretStorage`, `password` et `keepPassword` (mêmes validations
 *   qu'à la création).
 * La présence de `mode` choisit le schéma : les messages d'erreur restent ceux de ce schéma.
 */
export const connectionPatchSchema = z.unknown().transform((value, ctx): ConnectionPatchInput => {
  const mode =
    value && typeof value === 'object' && !Array.isArray(value) ? (value as { mode?: unknown }).mode : undefined;
  const schema = mode === undefined ? patchMetaSchema : mode === 'fields' ? patchFieldsSchema : patchUriSchema;
  const r = schema.safeParse(value);
  if (!r.success) {
    for (const issue of r.error.issues) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
    return z.NEVER;
  }
  return r.data;
});

/** PUT /api/connections/[id]/secret */
export const connectionSecretSchema = z
  .object({
    password: passwordSchema,
    secretStorage: z.enum(['keyring', 'session']).default('keyring'),
  })
  .strict();

export const connectionIdParamsSchema = z.object({ id: idSchema });
