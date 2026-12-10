import { z } from 'zod';
import { collectionListSchema, destinationDbNameSchema, idSchema, sourceDbNameSchema } from './names';

export const readPreferenceSchema = z.enum([
  'primary',
  'primaryPreferred',
  'secondary',
  'secondaryPreferred',
  'nearest',
]);

export const compareLevelSchema = z.enum(['quick', 'hash', 'deep']);

/** Référence source : connexion + base + sélection éventuelle de collections. */
export const sourceRefSchema = z
  .object({
    connectionId: idSchema,
    db: sourceDbNameSchema,
    collections: collectionListSchema.optional(),
  })
  .strict();

/** Référence destination : la base doit être nouvelle (vide). */
export const destinationRefSchema = z
  .object({
    connectionId: idSchema,
    db: destinationDbNameSchema,
  })
  .strict();

export const numParallelCollectionsSchema = z.number().int().min(1).max(16);
export const numInsertionWorkersSchema = z.number().int().min(1).max(16);

/** Confirmation saisie par l'utilisateur (nom de la base de destination). */
export const confirmationSchema = z.string().min(1).max(64);

/** Empreinte hexadécimale SHA-256 d'un plan. */
export const planHashSchema = z.string().regex(/^[a-f0-9]{64}$/, 'Empreinte de plan invalide.');
