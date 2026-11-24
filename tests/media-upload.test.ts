import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import type { PrismaClient } from '@prisma/client';
import {
  MAX_MEDIA_UPLOAD_BYTES,
  processUploadedImage,
  uploadCreatorImage,
  type MediaStorageAdapter,
} from '../src/playsets/media';
import { invalidateSettingsCache } from '../src/admin/flags';
import type { Env } from '../src/env';

const testEnv: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: '',
  frontendOrigins: [],
  gameTokenTtlDays: 7,
  rateLimit: { windowMs: 60_000, max: 100, sessionMax: 20, answerMax: 100, readMax: 100 },
  logLevel: 'fatal',
  supabase: { url: 'https://proj.supabase.co', anonKey: 'anon' },
  playsetImagesBucket: 'playset-images',
  trustProxy: 0,
  providerKeys: {},
};

describe('playset WebP media upload pipeline', () => {
  it('resizes >512px images to <=512px, strips EXIF, and encodes as WebP', async () => {
    const rawPng = await sharp({
      create: {
        width: 1200,
        height: 800,
        channels: 4,
        background: { r: 40, g: 120, b: 220, alpha: 1 },
      },
    })
      .withMetadata({ exif: { IFD0: { Copyright: 'Secret Author' } } })
      .jpeg()
      .toBuffer();

    const processed = await processUploadedImage(rawPng);
    expect(processed.contentType).toBe('image/webp');
    expect(processed.width).toBe(512);
    expect(processed.height).toBeLessThanOrEqual(512);
    expect(processed.sha256).toMatch(/^[0-9a-f]{64}$/);

    const outMeta = await sharp(processed.buffer).metadata();
    expect(outMeta.format).toBe('webp');
    expect(outMeta.exif).toBeUndefined();
  });

  it('rejects SVGs, HTML payloads, corrupt files, and >2 MB payloads', async () => {
    await expect(
      processUploadedImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_IMAGE' });

    await expect(
      processUploadedImage(Buffer.from('<html><body>nope</body></html>')),
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_IMAGE' });

    await expect(processUploadedImage(Buffer.from('not an image'))).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_IMAGE',
    });

    await expect(
      processUploadedImage(Buffer.alloc(MAX_MEDIA_UPLOAD_BYTES + 1, 1)),
    ).rejects.toMatchObject({ statusCode: 413, code: 'PAYLOAD_TOO_LARGE' });
  });

  it('blocks known banned sha256 hashes and stores valid uploads cleanly', async () => {
    invalidateSettingsCache();
    const rawPng = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 3,
        background: { r: 255, g: 0, b: 0 },
      },
    })
      .png()
      .toBuffer();

    const storage: MediaStorageAdapter = {
      ensureBucket: vi.fn().mockResolvedValue(undefined),
      upload: vi.fn(async (p) => `https://proj.supabase.co/storage/v1/object/public/playset-images/${p}`),
      publicPrefix: () => 'https://proj.supabase.co/storage/v1/object/public/playset-images/',
    };

    const blockedPrisma = {
      appSetting: { findMany: vi.fn().mockResolvedValue([]) },
      blockedMediaHash: { findUnique: vi.fn().mockResolvedValue({ sha256: 'blocked' }) },
    } as unknown as PrismaClient;

    await expect(
      uploadCreatorImage(blockedPrisma, testEnv, 'creator-1', rawPng, storage),
    ).rejects.toMatchObject({ statusCode: 400, code: 'BLOCKED_IMAGE' });
    expect(storage.upload).not.toHaveBeenCalled();

    const okPrisma = {
      appSetting: { findMany: vi.fn().mockResolvedValue([]) },
      blockedMediaHash: { findUnique: vi.fn().mockResolvedValue(null) },
      uploadedMedia: {
        upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => ({
          id: '11111111-1111-4111-8111-111111111111',
          ...create,
        })),
      },
    } as unknown as PrismaClient;

    const uploaded = await uploadCreatorImage(okPrisma, testEnv, 'creator-1', rawPng, storage);
    expect(uploaded.id).toBe('11111111-1111-4111-8111-111111111111');
    expect(uploaded.publicUrl).toContain('/creator-1/');
    expect(storage.upload).toHaveBeenCalledTimes(1);
  });
});
