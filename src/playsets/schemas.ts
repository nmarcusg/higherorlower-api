import { z } from 'zod';

export const PLAYSET_DEFAULT_PAGE_SIZE = 20;
export const PLAYSET_MAX_PAGE_SIZE = 50;

/** Pagination for `GET /playsets`; unknown query keys are stripped. */
export const listPlaysetsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(PLAYSET_MAX_PAGE_SIZE).default(PLAYSET_DEFAULT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Readable, URL-safe playset identifiers (system slugs and uuids both fit). */
export const playsetIdParamSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Invalid playset id.'),
});

export type ListPlaysetsQuery = z.infer<typeof listPlaysetsQuerySchema>;
