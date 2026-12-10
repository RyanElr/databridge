import { z } from 'zod';
import {
  compareLevelSchema,
  confirmationSchema,
  destinationRefSchema,
  numInsertionWorkersSchema,
  numParallelCollectionsSchema,
  planHashSchema,
  readPreferenceSchema,
  sourceRefSchema,
} from './common';
import { idSchema } from './names';

export const toolTuningSchema = z
  .object({
    readPreference: readPreferenceSchema.optional(),
    numParallelCollections: numParallelCollectionsSchema.optional(),
    numInsertionWorkersPerCollection: numInsertionWorkersSchema.optional(),
  })
  .strict();

/** POST /api/migrations/dry-run : un `MigrationPlan`. */
export const migrationPlanSchema = z
  .object({
    source: sourceRefSchema,
    destination: destinationRefSchema,
    verify: compareLevelSchema.default('quick'),
    tuning: toolTuningSchema.default({}),
    /** `dbHash` sur la source (S0 / S1) : option explicite, désactivée par défaut. */
    hashSource: z.boolean().optional(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.source.connectionId === p.destination.connectionId && p.source.db === p.destination.db) {
      ctx.addIssue({
        code: 'custom',
        path: ['destination', 'db'],
        message: 'La destination doit être différente de la source.',
      });
    }
  });

/** POST /api/migrations */
export const migrationStartSchema = z
  .object({
    dryRunId: idSchema,
    planHash: planHashSchema,
    confirmation: confirmationSchema,
  })
  .strict();

export type MigrationPlanInput = z.input<typeof migrationPlanSchema>;
export type MigrationStartInput = z.output<typeof migrationStartSchema>;
