import { z } from 'zod';

export const PLAYSET_DEFAULT_PAGE_SIZE = 20;
export const PLAYSET_MAX_PAGE_SIZE = 50;

const emptyQueryToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/** Pagination and optional filtering for `GET /playsets`; unknown query keys are stripped. */
export const listPlaysetsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(PLAYSET_MAX_PAGE_SIZE).default(PLAYSET_DEFAULT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).default(0),
  q: z.preprocess(emptyQueryToUndefined, z.string().trim().min(1).max(100).optional()),
  kind: z.enum(['all', 'system', 'custom']).default('all'),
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

// --- Creator (owner-scoped) authoring -----------------------------------------
//
// Field and item limits are intentionally separate from the request-body byte
// caps enforced in middleware (128 KiB for creator routes, 32 KiB elsewhere).
// These bound individual strings and the number of items per set.

export const CREATOR_TITLE_MIN = 3;
export const CREATOR_TITLE_MAX = 100;
export const CREATOR_DESCRIPTION_MAX = 500;
export const CREATOR_METRIC_NAME_MAX = 60;
export const CREATOR_METRIC_UNIT_MAX = 60;
export const CREATOR_ITEMS_MAX = 200;
export const CREATOR_PUBLISH_MIN_ITEMS = 5;
export const CREATOR_ITEM_NAME_MAX = 100;
export const CREATOR_DISPLAY_VALUE_MAX = 100;
export const CREATOR_SOURCE_LABEL_MAX = 100;
export const CREATOR_IMAGE_URL_MAX = 500;

const creatorVisibility = z.enum(['PUBLIC', 'UNLISTED', 'PRIVATE']);

/**
 * A comparison value must be a finite JSON number. `NaN`/`Infinity` are rejected
 * here; magnitude and scale are additionally enforced server-side after
 * normalization (see `normalizeValue` in the service).
 */
const creatorItemValue = z.number().finite();

/** Creators supply a hosted https URL; the server stores it verbatim. */
const creatorImageUrl = z
  .string()
  .trim()
  .max(CREATOR_IMAGE_URL_MAX)
  .refine((value) => {
    try {
      return new URL(value).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Image URL must be an https URL.');

const creatorItemFields = {
  name: z.string().min(1).max(CREATOR_ITEM_NAME_MAX),
  value: creatorItemValue,
  displayValue: z.string().max(CREATOR_DISPLAY_VALUE_MAX).optional(),
  imageUrl: creatorImageUrl.nullable().optional(),
  mediaId: z.string().uuid().nullable().optional(),
  sourceLabel: z.string().min(1).max(CREATOR_SOURCE_LABEL_MAX),
  sourceYear: z.number().int().nullable().optional(),
};

/** Create item: the server owns `id`, so it is rejected. */
export const createCreatorItemSchema = z.object(creatorItemFields).strict();

/** Update item: an optional existing `id` marks a retained item; omitting
 * `imageUrl` keeps the stored one, `null` clears it. */
export const updateCreatorItemSchema = z
  .object({ ...creatorItemFields, id: z.string().min(1).max(64).optional() })
  .strict();

const creatorPlaysetFields = {
  title: z.string().min(CREATOR_TITLE_MIN).max(CREATOR_TITLE_MAX),
  description: z.string().max(CREATOR_DESCRIPTION_MAX),
  metricName: z.string().min(1).max(CREATOR_METRIC_NAME_MAX),
  metricUnit: z.string().trim().min(1).max(CREATOR_METRIC_UNIT_MAX),
  decimalPlaces: z.number().int().min(0).max(6).nullable().optional(),
  visibility: creatorVisibility.optional(),
};

/**
 * `POST /me/playsets`. Independent of the update schema (never `.extend()`d) so
 * create-only rules (no item `id`) cannot leak into update.
 */
export const createCreatorPlaysetSchema = z
  .object({
    ...creatorPlaysetFields,
    items: z.array(createCreatorItemSchema).max(CREATOR_ITEMS_MAX).default([]),
  })
  .strict();

/**
 * `PUT /me/playsets/:id`. `items` is **required** (full replacement, no default);
 * an empty array is allowed while the set is a draft. `expectedRevision` is the
 * optimistic-concurrency guard.
 */
export const updateCreatorPlaysetSchema = z
  .object({
    ...creatorPlaysetFields,
    items: z.array(updateCreatorItemSchema).max(CREATOR_ITEMS_MAX),
    expectedRevision: z.number().int().min(1),
  })
  .strict();

/** Body for publish/unpublish/archive: optimistic-concurrency revision guard. */
export const revisionBodySchema = z
  .object({ expectedRevision: z.number().int().min(1) })
  .strict();

/** Optional optimistic-concurrency revision guard passed cleanly in DELETE query string. */
export const deletePlaysetQuerySchema = z.object({
  expectedRevision: z.coerce.number().int().min(1).optional(),
});

export const reportPlaysetSchema = z
  .object({
    reason: z.enum(['OFFENSIVE', 'SEXUAL', 'SPAM', 'MISLEADING', 'COPYRIGHT', 'OTHER']),
    details: z.string().trim().max(500).optional(),
    deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  })
  .strict();

export type CreateCreatorPlaysetBody = z.infer<typeof createCreatorPlaysetSchema>;
export type UpdateCreatorPlaysetBody = z.infer<typeof updateCreatorPlaysetSchema>;
export type RevisionBody = z.infer<typeof revisionBodySchema>;
export type DeletePlaysetQuery = z.infer<typeof deletePlaysetQuerySchema>;
export type ReportPlaysetBody = z.infer<typeof reportPlaysetSchema>;
