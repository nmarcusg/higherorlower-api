import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { sizedImageUrl } from './image-url';

const MAX_SOURCE_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MiB safety bound per upstream image
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_MS = 12_000;
export const DEFAULT_CATALOG_IMAGES_BUCKET = 'catalog-images';

export interface CompressedImage {
  buffer: Buffer;
  contentType: string;
  extension: 'webp' | 'png' | 'jpg' | 'svg';
  originalBytes: number;
  compressedBytes: number;
  sha256: string;
}

export type BinaryFetch = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface ImageUploader {
  ensureBucket(): Promise<void>;
  upload(path: string, buffer: Buffer, contentType: string): Promise<string>;
  isManagedUrl(url: string): boolean;
}

export interface IngestCatalogImagesOptions {
  supabaseUrl?: string;
  supabaseSecretKey?: string;
  bucket?: string;
  fetchImpl?: BinaryFetch;
  uploader?: ImageUploader;
  concurrency?: number;
  timeoutMs?: number;
}

/**
 * Compress an image strictly losslessly while stripping non-pixel metadata
 * (EXIF, XMP, ICC bloat).
 *
 * Strategy:
 * - SVGs are returned as-is.
 * - Raster images are normalized for orientation and encoded as lossless WebP
 *   (`lossless: true, effort: 6`).
 * - For non-JPEG formats, lossless PNG (`compressionLevel: 9`) is also checked,
 *   and the smallest strictly lossless output (including the original buffer)
 *   is chosen so compression never inflates payload size or loses pixel fidelity.
 */
export async function compressImageLossless(
  input: Buffer,
  contentTypeHint?: string | null,
): Promise<CompressedImage> {
  if (input.length === 0) {
    throw new Error('Image buffer is empty.');
  }
  const normalizedHint = (contentTypeHint ?? '').split(';')[0].trim().toLowerCase();
  if (normalizedHint === 'image/svg+xml' || input.subarray(0, 256).toString('utf8').includes('<svg')) {
    const sha256 = createHash('sha256').update(input).digest('hex');
    return {
      buffer: input,
      contentType: 'image/svg+xml',
      extension: 'svg',
      originalBytes: input.length,
      compressedBytes: input.length,
      sha256,
    };
  }

  const metadata = await sharp(input).metadata();
  const sourceFormat = metadata.format;
  const webpBuffer = await sharp(input)
    .rotate()
    .webp({ lossless: true, effort: 6 })
    .toBuffer();

  type Candidate = { buffer: Buffer; contentType: string; extension: 'webp' | 'png' | 'jpg' };
  const candidates: Candidate[] = [
    { buffer: webpBuffer, contentType: 'image/webp', extension: 'webp' },
  ];

  if (sourceFormat === 'jpeg') {
    candidates.push({ buffer: input, contentType: 'image/jpeg', extension: 'jpg' });
  } else {
    const pngBuffer = await sharp(input)
      .rotate()
      .png({ compressionLevel: 9, palette: false })
      .toBuffer();
    candidates.push({ buffer: pngBuffer, contentType: 'image/png', extension: 'png' });
    if (sourceFormat === 'webp') {
      candidates.push({ buffer: input, contentType: 'image/webp', extension: 'webp' });
    } else if (sourceFormat === 'png') {
      candidates.push({ buffer: input, contentType: 'image/png', extension: 'png' });
    }
  }

  let best = candidates[0];
  for (const candidate of candidates.slice(1)) {
    if (candidate.buffer.length < best.buffer.length) best = candidate;
  }

  const sha256 = createHash('sha256').update(best.buffer).digest('hex');
  return {
    buffer: best.buffer,
    contentType: best.contentType,
    extension: best.extension,
    originalBytes: input.length,
    compressedBytes: best.buffer.length,
    sha256,
  };
}

function createSupabaseImageUploader(supabaseUrl: string, secretKey: string, bucket: string): ImageUploader {
  const base = supabaseUrl.replace(/\/+$/, '');
  const publicPrefix = `${base}/storage/v1/object/public/${bucket}/`;
  const client: SupabaseClient = createClient(base, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let bucketReady = false;

  return {
    async ensureBucket() {
      if (bucketReady) return;
      const { error } = await client.storage.createBucket(bucket, { public: true });
      if (error && !/already exists|duplicate/i.test(error.message)) {
        throw new Error(`Could not initialize image bucket: ${error.message}`);
      }
      bucketReady = true;
    },
    async upload(path: string, buffer: Buffer, contentType: string): Promise<string> {
      const { error } = await client.storage.from(bucket).upload(path, buffer, {
        contentType,
        cacheControl: '31536000',
        upsert: true,
      });
      if (error) throw new Error(`Image upload failed: ${error.message}`);
      return `${publicPrefix}${path}`;
    },
    isManagedUrl(url: string): boolean {
      return url.startsWith(publicPrefix);
    },
  };
}

/**
 * Ingest and losslessly compress provider images during catalog refresh.
 *
 * When object storage (Supabase Storage) is configured, each unique provider
 * image is downloaded, losslessly compressed with `sharp`, and uploaded to a
 * public immutable CDN bucket keyed by content SHA-256. When storage is not
 * configured or an individual upstream image fails, URLs fall back cleanly to
 * `sizedImageUrl()`.
 */
export async function ingestCatalogImages<T extends { imageUrl: string | null }>(
  items: T[],
  options: IngestCatalogImagesOptions = {},
): Promise<{ items: T[]; compressedCount: number; savedBytes: number; failedCount: number }> {
  const bucket = options.bucket || DEFAULT_CATALOG_IMAGES_BUCKET;
  const uploader = options.uploader ??
    (options.supabaseUrl && options.supabaseSecretKey
      ? createSupabaseImageUploader(options.supabaseUrl, options.supabaseSecretKey, bucket)
      : null);

  if (!uploader) {
    return {
      items: items.map((item) => ({ ...item, imageUrl: sizedImageUrl(item.imageUrl) })),
      compressedCount: 0,
      savedBytes: 0,
      failedCount: 0,
    };
  }

  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as BinaryFetch);
  if (typeof fetchImpl !== 'function') {
    return {
      items: items.map((item) => ({ ...item, imageUrl: sizedImageUrl(item.imageUrl) })),
      compressedCount: 0,
      savedBytes: 0,
      failedCount: 0,
    };
  }

  try {
    await uploader.ensureBucket();
  } catch {
    return {
      items: items.map((item) => ({ ...item, imageUrl: sizedImageUrl(item.imageUrl) })),
      compressedCount: 0,
      savedBytes: 0,
      failedCount: 0,
    };
  }

  const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const uniqueUrls = new Set<string>();
  for (const item of items) {
    const normalized = sizedImageUrl(item.imageUrl);
    if (normalized && /^https:\/\//i.test(normalized) && !uploader.isManagedUrl(normalized)) {
      uniqueUrls.add(normalized);
    }
  }

  const resolvedBySource = new Map<string, string>();
  let compressedCount = 0;
  let savedBytes = 0;
  let failedCount = 0;

  const queue = [...uniqueUrls];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      const sourceUrl = queue.shift();
      if (!sourceUrl) break;
      try {
        let response: Awaited<ReturnType<BinaryFetch>> | null = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            response = await fetchImpl(sourceUrl, {
              signal: controller.signal,
              headers: {
                Accept: 'image/webp,image/png,image/jpeg,image/*;q=0.8',
                'User-Agent': 'HigherOrLowerCatalogBot/1.0 (https://higher-lower-mult.vercel.app)',
              },
            });
          } finally {
            clearTimeout(timer);
          }
          if (response.status !== 429 && response.status !== 503) break;
          if (attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
          }
        }
        if (!response || !response.ok) {
          failedCount += 1;
          continue;
        }
        const contentType = response.headers?.get('content-type') ?? '';
        if (contentType && !contentType.toLowerCase().startsWith('image/')) {
          failedCount += 1;
          continue;
        }
        const arrayBuffer = await response.arrayBuffer();
        if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_SOURCE_IMAGE_BYTES) {
          failedCount += 1;
          continue;
        }
        const compressed = await compressImageLossless(Buffer.from(arrayBuffer), contentType);
        const uploadTimeoutMs = Math.max(15_000, timeoutMs);
        const publicUrl = await Promise.race([
          uploader.upload(
            `${compressed.sha256}.${compressed.extension}`,
            compressed.buffer,
            compressed.contentType,
          ),
          new Promise<never>((_, reject) => {
            const uploadTimer = setTimeout(() => reject(new Error('Image upload timed out.')), uploadTimeoutMs);
            uploadTimer.unref();
          }),
        ]);
        resolvedBySource.set(sourceUrl, publicUrl);
        compressedCount += 1;
        savedBytes += Math.max(0, compressed.originalBytes - compressed.compressedBytes);
      } catch {
        failedCount += 1;
      }
    }
  });
  await Promise.all(workers);

  return {
    items: items.map((item) => {
      const normalized = sizedImageUrl(item.imageUrl);
      if (!normalized) return { ...item, imageUrl: null };
      return { ...item, imageUrl: resolvedBySource.get(normalized) ?? normalized };
    }),
    compressedCount,
    savedBytes,
    failedCount,
  };
}
