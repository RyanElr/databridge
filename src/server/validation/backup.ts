import { z } from 'zod';
import { confirmationSchema, numParallelCollectionsSchema, readPreferenceSchema } from './common';
import { collectionSelectionSchema, idSchema, sourceDbNameSchema } from './names';

/** POST /api/backups : un `BackupRequest`. */
export const backupRequestSchema = z
  .object({
    connectionId: idSchema,
    db: sourceDbNameSchema,
    collections: collectionSelectionSchema.default('all'),
    tuning: z
      .object({
        readPreference: readPreferenceSchema.optional(),
        numParallelCollections: numParallelCollectionsSchema.optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

/** DELETE /api/backups/[id] : suppression du fichier, confirmation saisie (identifiant ou nom de base). */
export const backupDeleteSchema = z.object({ confirmation: confirmationSchema }).strict();

export const backupIdParamsSchema = z.object({ id: idSchema });

/** GET /api/backups/[id]/download?ticket= */
export const downloadTicketQuerySchema = z.object({
  ticket: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/, 'Ticket invalide.'),
});

export type BackupRequestInput = z.input<typeof backupRequestSchema>;
