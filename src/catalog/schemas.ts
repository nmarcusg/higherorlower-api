import { z } from 'zod';

/** Stable category IDs are lowercase slugs. */
export const categoryIdParamSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'Invalid category id.'),
});
