/**
 * Known catalog sources serve multi-megabyte originals. Rewrite them to their
 * thumbnail forms so the first paint does not wait on a 1–2 MB download.
 * Unknown URLs are returned unchanged.
 */
const WIKIMEDIA_THUMB_WIDTH = 500;
const COVER_ART_SIZE = 500;

export function sizedImageUrl(imageUrl: string | null): string | null {
  if (!imageUrl) return null;
  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    return imageUrl;
  }
  if (url.protocol !== 'https:') return imageUrl;

  if (url.hostname === 'commons.wikimedia.org' && url.pathname.startsWith('/wiki/Special:FilePath/')) {
    if (!url.searchParams.has('width')) url.searchParams.set('width', String(WIKIMEDIA_THUMB_WIDTH));
    return url.href;
  }

  if (url.hostname === 'archive.org' || url.hostname === 'ia800000.us.archive.org') {
    const release = /^\/download\/mbid-([0-9a-f-]{36})(?:[/-]|$)/i.exec(url.pathname);
    if (release) return `https://coverartarchive.org/release/${release[1]}/front-${COVER_ART_SIZE}`;
  }

  return imageUrl;
}
