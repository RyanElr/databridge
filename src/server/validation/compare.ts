import { z } from 'zod';
import { compareLevelSchema, sourceRefSchema } from './common';

/** POST /api/compare : un `CompareRequest` (lecture seule des deux côtés). */
export const compareRequestSchema = z
  .object({
    a: sourceRefSchema,
    b: sourceRefSchema,
    level: compareLevelSchema.default('quick'),
    fieldPaths: z.boolean().default(false),
    /** Absent : réglage `deepCompareSampleLimit` (appliqué par `submitCompare`). */
    sampleLimit: z.number().int().min(0).max(100_000).optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.a.connectionId === r.b.connectionId && r.a.db === r.b.db) {
      ctx.addIssue({ code: 'custom', path: ['b', 'db'], message: 'Comparer une base avec elle-même n’a pas de sens.' });
    }
  });

export type CompareRequestInput = z.input<typeof compareRequestSchema>;
