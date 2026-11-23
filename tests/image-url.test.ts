import { describe, expect, it } from 'vitest';
import { sizedImageUrl } from '../src/catalog/image-url';

describe('sizedImageUrl', () => {
  it('returns null/unknown values unchanged', () => {
    expect(sizedImageUrl(null)).toBeNull();
    expect(sizedImageUrl('not a url')).toBe('not a url');
    expect(sizedImageUrl('https://static-cdn.jtvnw.net/a.png')).toBe('https://static-cdn.jtvnw.net/a.png');
    expect(sizedImageUrl('http://commons.wikimedia.org/wiki/Special:FilePath/A.jpg')).toBe('http://commons.wikimedia.org/wiki/Special:FilePath/A.jpg');
  });

  it('asks Wikimedia for a bounded thumbnail', () => {
    expect(sizedImageUrl('https://commons.wikimedia.org/wiki/Special:FilePath/Nightwish_au_Rockhal_2015.JPG'))
      .toBe('https://commons.wikimedia.org/wiki/Special:FilePath/Nightwish_au_Rockhal_2015.JPG?width=500');
  });

  it('does not duplicate an explicit Wikimedia width', () => {
    const sized = 'https://commons.wikimedia.org/wiki/Special:FilePath/A.jpg?width=320';
    expect(sizedImageUrl(sized)).toBe(sized);
  });

  it('maps Cover Art Archive originals to the 500px release image', () => {
    expect(sizedImageUrl('https://archive.org/download/mbid-2fdcc2d7-50b9-4b27-8262-8cf9e31aaa4d/mbid-2fdcc2d7-50b9-4b27-8262-8cf9e31aaa4d-11664602418.jpg'))
      .toBe('https://coverartarchive.org/release/2fdcc2d7-50b9-4b27-8262-8cf9e31aaa4d/front-500');
  });

  it('leaves unrelated archive.org paths alone', () => {
    const url = 'https://archive.org/download/other/file.jpg';
    expect(sizedImageUrl(url)).toBe(url);
  });
});
