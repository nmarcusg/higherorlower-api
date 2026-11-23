import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { compressImageLossless, ingestCatalogImages, type ImageUploader } from '../src/catalog/image-compression';

describe('catalog lossless image compression', () => {
  it('compresses a PNG losslessly with bit-exact pixel preservation', async () => {
    const width = 64;
    const height = 64;
    const raw = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 4;
        raw[offset] = (x * 4) % 256;
        raw[offset + 1] = (y * 4) % 256;
        raw[offset + 2] = ((x + y) * 2) % 256;
        raw[offset + 3] = 255;
      }
    }
    const uncompressedPng = await sharp(raw, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 0 })
      .toBuffer();

    const compressed = await compressImageLossless(uncompressedPng, 'image/png');
    expect(compressed.compressedBytes).toBeLessThan(compressed.originalBytes);
    expect(['image/webp', 'image/png']).toContain(compressed.contentType);

    // Verify lossless round-trip: every RGBA pixel matches the input exactly.
    const decoded = await sharp(compressed.buffer).ensureAlpha().raw().toBuffer();
    expect(decoded.equals(raw)).toBe(true);
  });

  it('deduplicates, compresses, uploads, and falls back to sizedImageUrl on failure', async () => {
    const png = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 20, g: 40, b: 80, alpha: 1 } },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();

    const uploads: Array<{ path: string; contentType: string; bytes: number }> = [];
    const uploader: ImageUploader = {
      ensureBucket: vi.fn(async () => undefined),
      upload: vi.fn(async (path, buffer, contentType) => {
        uploads.push({ path, contentType, bytes: buffer.length });
        return `https://cdn.example.supabase.co/storage/v1/object/public/catalog-images/${path}`;
      }),
      isManagedUrl: (url) => url.startsWith('https://cdn.example.supabase.co/storage/v1/object/public/catalog-images/'),
    };

    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('broken')) {
        return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null) },
        arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
      };
    });

    const result = await ingestCatalogImages(
      [
        { name: 'One', imageUrl: 'https://commons.wikimedia.org/wiki/Special:FilePath/Example.png' },
        { name: 'Two', imageUrl: 'https://commons.wikimedia.org/wiki/Special:FilePath/Example.png' },
        { name: 'Broken', imageUrl: 'https://commons.wikimedia.org/wiki/Special:FilePath/broken.png' },
        { name: 'Null', imageUrl: null },
      ],
      { uploader, fetchImpl },
    );

    expect(result.compressedCount).toBe(1);
    expect(result.failedCount).toBe(1);
    expect(uploads).toHaveLength(1);
    expect(result.items[0].imageUrl).toMatch(/^https:\/\/cdn\.example\.supabase\.co\/storage\/v1\/object\/public\/catalog-images\/[0-9a-f]{64}\.(webp|png)$/);
    expect(result.items[1].imageUrl).toBe(result.items[0].imageUrl);
    // Failed download falls back to sized thumbnail URL instead of raw multi-MB original.
    expect(result.items[2].imageUrl).toBe('https://commons.wikimedia.org/wiki/Special:FilePath/broken.png?width=500');
    expect(result.items[3].imageUrl).toBeNull();
  });
});
