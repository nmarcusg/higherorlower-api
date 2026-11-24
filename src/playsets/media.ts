import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { ApiError } from '../middleware/error-handler';
import { assertFeatureEnabled } from '../admin/flags';

export const MAX_MEDIA_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_MEDIA_DIMENSION = 512;
const MAX_SOURCE_PIXELS = 25_000_000;
const ALLOWED_RASTER_FORMATS = new Set([
  'jpeg',
  'png',
  'webp',
  'gif',
  'avif',
  'tiff',
  'heif',
]);

export interface ProcessedUploadedImage {
  buffer: Buffer;
  contentType: 'image/webp';
  width: number;
  height: number;
  byteSize: number;
  sha256: string;
}

export interface MediaStorageAdapter {
  ensureBucket(): Promise<void>;
  upload(path: string, buffer: Buffer, contentType: string): Promise<string>;
  remove?(path: string): Promise<void>;
  publicPrefix(): string;
}

export interface UploadedMediaSummary {
  id: string;
  publicUrl: string;
  sha256: string;
  byteSize: number;
  width: number;
  height: number;
}

export function playsetMediaPublicPrefix(env: Env): string | null {
  const url = env.supabase.url?.replace(/\/+$/, '');
  if (!url) return null;
  const bucket = env.playsetImagesBucket || 'playset-images';
  return `${url}/storage/v1/object/public/${bucket}/`;
}

export function createSupabaseMediaStorage(env: Env): MediaStorageAdapter | null {
  const base = env.supabase.url?.replace(/\/+$/, '');
  const secretKey = env.supabase.secretKey;
  if (!base || !secretKey) return null;

  const bucket = env.playsetImagesBucket || 'playset-images';
  const prefix = `${base}/storage/v1/object/public/${bucket}/`;
  const client: SupabaseClient = createClient(base, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let bucketReady = false;

  return {
    async ensureBucket() {
      if (bucketReady) return;
      const { data: existing, error: getErr } = await client.storage.getBucket(bucket);
      if (existing && !getErr) {
        bucketReady = true;
        return;
      }
      const { error } = await client.storage.createBucket(bucket, { public: true });
      if (error && !/already exists|duplicate/i.test(error.message)) {
        throw new Error(`Could not initialize playset images bucket: ${error.message}`);
      }
      bucketReady = true;
    },
    async upload(path: string, buffer: Buffer, contentType: string): Promise<string> {
      const { error } = await client.storage.from(bucket).upload(path, buffer, {
        contentType,
        cacheControl: '31536000',
        upsert: true,
      });
      if (error) {
        throw new Error(`Media upload failed: ${error.message}`);
      }
      return `${prefix}${path}`;
    },
    async remove(path: string): Promise<void> {
      await client.storage.from(bucket).remove([path]);
    },
    publicPrefix() {
      return prefix;
    },
  };
}

/**
 * Decode, validate, EXIF-strip, resize (<= 512px) and re-encode an uploaded image as WebP.
 */
export async function processUploadedImage(raw: Buffer): Promise<ProcessedUploadedImage> {
  if (!Buffer.isBuffer(raw) || raw.length === 0) {
    throw ApiError.badRequest('Upload an image file.', 'INVALID_IMAGE');
  }
  if (raw.length > MAX_MEDIA_UPLOAD_BYTES) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Image file must be 2 MB or smaller.');
  }

  const head = raw.subarray(0, 512).toString('utf8').toLowerCase();
  if (head.includes('<svg') || head.includes('<?xml') || head.includes('<!doctype') || head.includes('<html')) {
    throw ApiError.badRequest(
      'SVG and HTML files are not allowed. Upload a PNG, JPEG, or WebP image.',
      'INVALID_IMAGE',
    );
  }

  let meta: sharp.Metadata;
  try {
    meta = await sharp(raw, { limitInputPixels: MAX_SOURCE_PIXELS }).metadata();
  } catch {
    throw ApiError.badRequest('Could not decode image file.', 'INVALID_IMAGE');
  }

  if (!meta.format || !ALLOWED_RASTER_FORMATS.has(meta.format)) {
    throw ApiError.badRequest(
      'Unsupported image format. Upload a PNG, JPEG, or WebP image.',
      'INVALID_IMAGE',
    );
  }
  if ((meta.pages ?? 1) > 1) {
    throw ApiError.badRequest('Animated images are not supported. Upload a static image.', 'INVALID_IMAGE');
  }
  if (!meta.width || !meta.height || meta.width * meta.height > MAX_SOURCE_PIXELS) {
    throw ApiError.badRequest('Image dimensions are too large.', 'IMAGE_TOO_LARGE');
  }

  let output: { data: Buffer; info: sharp.OutputInfo };
  try {
    output = await sharp(raw, { pages: 1, limitInputPixels: MAX_SOURCE_PIXELS })
      .rotate()
      .resize(MAX_MEDIA_DIMENSION, MAX_MEDIA_DIMENSION, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw ApiError.badRequest('Could not process image file.', 'INVALID_IMAGE');
  }

  const sha256 = createHash('sha256').update(output.data).digest('hex');
  return {
    buffer: output.data,
    contentType: 'image/webp',
    width: output.info.width,
    height: output.info.height,
    byteSize: output.data.length,
    sha256,
  };
}

export async function uploadCreatorImage(
  prisma: PrismaClient,
  env: Env,
  creatorId: string,
  rawBuffer: Buffer,
  storageOverride?: MediaStorageAdapter | null,
): Promise<UploadedMediaSummary> {
  await assertFeatureEnabled(
    prisma,
    env,
    'creator.upload.enabled',
    'Image uploads are temporarily disabled by administrators.',
  );

  const processed = await processUploadedImage(rawBuffer);

  const blocked = await prisma.blockedMediaHash.findUnique({
    where: { sha256: processed.sha256 },
    select: { sha256: true },
  });
  if (blocked) {
    throw ApiError.badRequest(
      'This image has been blocked by moderation and cannot be uploaded.',
      'BLOCKED_IMAGE',
    );
  }

  const adapter = storageOverride !== undefined ? storageOverride : createSupabaseMediaStorage(env);
  if (!adapter) {
    throw new ApiError(
      503,
      'MEDIA_STORAGE_UNAVAILABLE',
      'Image storage is not configured on this server.',
    );
  }

  await adapter.ensureBucket();
  const storagePath = `${creatorId}/${processed.sha256}.webp`;
  const publicUrl = await adapter.upload(storagePath, processed.buffer, processed.contentType);

  const record = await prisma.uploadedMedia.upsert({
    where: { storagePath },
    create: {
      creatorId,
      storagePath,
      publicUrl,
      sha256: processed.sha256,
      byteSize: processed.byteSize,
      width: processed.width,
      height: processed.height,
    },
    update: {
      publicUrl,
      byteSize: processed.byteSize,
      width: processed.width,
      height: processed.height,
    },
  });

  return {
    id: record.id,
    publicUrl: record.publicUrl,
    sha256: record.sha256,
    byteSize: record.byteSize,
    width: record.width,
    height: record.height,
  };
}

export async function deleteStorageObject(env: Env, storagePath: string): Promise<void> {
  const adapter = createSupabaseMediaStorage(env);
  if (!adapter?.remove) return;
  try {
    await adapter.remove(storagePath);
  } catch {
    // Storage deletion is best-effort after DB metadata and item links are cleared.
  }
}
