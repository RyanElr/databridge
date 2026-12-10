import { z } from 'zod';
import {
  compareLevelSchema,
  confirmationSchema,
  destinationRefSchema,
  numInsertionWorkersSchema,
  planHashSchema,
} from './common';
import { collectionSelectionSchema, idSchema, sourceDbNameSchema } from './names';

/** POST /api/restores/dry-run : un `RestoreRequest` (destination = nouvelle base vide). */
export const restoreRequestSchema = z
  .object({
    backupId: idSchema,
    archiveDb: sourceDbNameSchema,
    destination: destinationRefSchema,
    collections: collectionSelectionSchema.default('all'),
    verify: compareLevelSchema.default('quick'),
    tuning: z
      .object({ numInsertionWorkersPerCollection: numInsertionWorkersSchema.optional() })
      .strict()
      .default({}),
  })
  .strict();

/** POST /api/restores : mêmes règles que la migration. */
export const restoreStartSchema = z
  .object({
    dryRunId: idSchema,
    planHash: planHashSchema,
    confirmation: confirmationSchema,
  })
  .strict();

export type RestoreRequestInput = z.input<typeof restoreRequestSchema>;
