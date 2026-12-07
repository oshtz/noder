import { describe, expect, it } from 'vitest';
import { extractFalOutputValues, extractOutputValues } from './outputs';

describe('extractOutputValues', () => {
  describe('text', () => {
    it('returns a string as a single value', () => {
      expect(extractOutputValues('hello', 'text')).toEqual(['hello']);
    });

    it('joins streamed token arrays into one string', () => {
      expect(extractOutputValues(['Hel', 'lo', ' world'], 'text')).toEqual(['Hello world']);
    });

    it('stringifies non-string array items', () => {
      expect(extractOutputValues(['a', 1, { b: 2 }], 'text')).toEqual(['a1{"b":2}']);
    });

    it('returns no values for null or undefined', () => {
      expect(extractOutputValues(null, 'text')).toEqual([]);
      expect(extractOutputValues(undefined, 'text')).toEqual([]);
    });

    it('stringifies objects', () => {
      expect(extractOutputValues({ answer: 'yes' }, 'text')).toEqual(['{"answer":"yes"}']);
    });

    it('keeps an empty string', () => {
      expect(extractOutputValues('', 'text')).toEqual(['']);
    });
  });

  describe('media', () => {
    it('returns a single URL as one value', () => {
      expect(extractOutputValues('https://example.com/a.png', 'image')).toEqual([
        'https://example.com/a.png',
      ]);
    });

    it('keeps one entry per file for arrays', () => {
      expect(
        extractOutputValues(['https://example.com/a.png', 'https://example.com/b.png'], 'image')
      ).toEqual(['https://example.com/a.png', 'https://example.com/b.png']);
    });

    it('reads the url of file-like objects', () => {
      expect(extractOutputValues({ url: 'https://example.com/v.mp4' }, 'video')).toEqual([
        'https://example.com/v.mp4',
      ]);
      expect(
        extractOutputValues(
          [{ url: 'https://example.com/a.wav' }, 'https://example.com/b.wav'],
          'audio'
        )
      ).toEqual(['https://example.com/a.wav', 'https://example.com/b.wav']);
    });

    it('flattens nested arrays', () => {
      expect(extractOutputValues([['a.png'], ['b.png', ['c.png']]], 'image')).toEqual([
        'a.png',
        'b.png',
        'c.png',
      ]);
    });

    it('skips empty strings and non-file entries', () => {
      expect(extractOutputValues(['', 'a.png', null, 7, { other: 'x' }], 'image')).toEqual([
        'a.png',
      ]);
    });

    it('finds files a model returns under named keys', () => {
      expect(extractOutputValues({ audio: 'https://cdn/a.mp3' }, 'audio')).toEqual([
        'https://cdn/a.mp3',
      ]);
      expect(
        extractOutputValues(
          { caption: 'a fox', images: ['https://cdn/1.png', { url: 'https://cdn/2.png' }] },
          'image'
        )
      ).toEqual(['https://cdn/1.png', 'https://cdn/2.png']);
    });

    it('ignores an empty url field', () => {
      expect(() => extractOutputValues({ url: '' }, 'image')).toThrow('Unexpected output format');
    });

    it('throws when nothing usable is found', () => {
      expect(() => extractOutputValues(null, 'image')).toThrow('Unexpected output format');
      expect(() => extractOutputValues([], 'video')).toThrow('Unexpected output format');
      expect(() => extractOutputValues('', 'audio')).toThrow('Unexpected output format');
      expect(() => extractOutputValues({ notUrl: 'x' }, 'image')).toThrow(
        'Unexpected output format'
      );
    });
  });
});

describe('extractFalOutputValues', () => {
  describe('text', () => {
    it('reads output, text or response, in that order', () => {
      expect(extractFalOutputValues({ output: 'from output', text: 'from text' }, 'text')).toEqual([
        'from output',
      ]);
      expect(extractFalOutputValues({ text: 'from text', response: 'r' }, 'text')).toEqual([
        'from text',
      ]);
      expect(extractFalOutputValues({ response: 'from response' }, 'text')).toEqual([
        'from response',
      ]);
    });

    it('skips empty and non-string candidates', () => {
      expect(extractFalOutputValues({ output: '', text: 'fallback' }, 'text')).toEqual([
        'fallback',
      ]);
      expect(extractFalOutputValues({ output: { nested: 1 }, response: 'ok' }, 'text')).toEqual([
        'ok',
      ]);
    });

    it('falls back to the serialized result', () => {
      expect(extractFalOutputValues({ other: 1 }, 'text')).toEqual(['{"other":1}']);
    });
  });

  describe('media', () => {
    it('reads images: [{ url }]', () => {
      expect(
        extractFalOutputValues(
          { images: [{ url: 'https://fal.media/a.png' }, { url: 'https://fal.media/b.png' }] },
          'image'
        )
      ).toEqual(['https://fal.media/a.png', 'https://fal.media/b.png']);
    });

    it('reads image: { url }', () => {
      expect(
        extractFalOutputValues({ image: { url: 'https://fal.media/a.png' } }, 'image')
      ).toEqual(['https://fal.media/a.png']);
    });

    it('reads video: { url } and video_url strings', () => {
      expect(
        extractFalOutputValues({ video: { url: 'https://fal.media/v.mp4' } }, 'video')
      ).toEqual(['https://fal.media/v.mp4']);
      expect(extractFalOutputValues({ video_url: 'https://fal.media/v2.mp4' }, 'video')).toEqual([
        'https://fal.media/v2.mp4',
      ]);
    });

    it('reads audio_file: { url } and audio: { url }', () => {
      expect(
        extractFalOutputValues({ audio_file: { url: 'https://fal.media/a.wav' } }, 'audio')
      ).toEqual(['https://fal.media/a.wav']);
      expect(
        extractFalOutputValues({ audio: { url: 'https://fal.media/b.wav' } }, 'audio')
      ).toEqual(['https://fal.media/b.wav']);
    });

    it('accepts data and blob URLs as plain strings', () => {
      expect(extractFalOutputValues({ image: 'data:image/png;base64,AAAA' }, 'image')).toEqual([
        'data:image/png;base64,AAAA',
      ]);
      expect(extractFalOutputValues({ output: 'blob:abc' }, 'image')).toEqual(['blob:abc']);
    });

    it('ignores plain strings that are not URLs', () => {
      expect(
        extractFalOutputValues(
          { image: 'not a url', output: 'https://fal.media/from-output.png' },
          'image'
        )
      ).toEqual(['https://fal.media/from-output.png']);
    });

    it('uses the first known key that yields files', () => {
      expect(
        extractFalOutputValues(
          {
            images: [],
            image: { url: 'https://fal.media/single.png' },
            output: 'https://fal.media/output.png',
          },
          'image'
        )
      ).toEqual(['https://fal.media/single.png']);
    });

    it('only looks at the keys of the requested type first', () => {
      expect(
        extractFalOutputValues(
          {
            images: [{ url: 'https://fal.media/thumb.png' }],
            video: { url: 'https://fal.media/v.mp4' },
          },
          'video'
        )
      ).toEqual(['https://fal.media/v.mp4']);
    });

    it('deep-scans unknown shapes for file-like objects', () => {
      expect(
        extractFalOutputValues(
          { data: { files: [{ url: 'https://fal.media/deep.png', content_type: 'image/png' }] } },
          'image'
        )
      ).toEqual(['https://fal.media/deep.png']);
    });

    it('ignores non-URL url fields while deep-scanning', () => {
      expect(() =>
        extractFalOutputValues({ data: { file: { url: 'relative/path.png' } } }, 'image')
      ).toThrow('fal.ai returned no output files');
    });

    it('throws when the result has no files', () => {
      expect(() => extractFalOutputValues({}, 'image')).toThrow('fal.ai returned no output files');
      expect(() => extractFalOutputValues(null, 'video')).toThrow(
        'fal.ai returned no output files'
      );
      expect(() => extractFalOutputValues('https://fal.media/a.png', 'image')).toThrow(
        'fal.ai returned no output files'
      );
      expect(() => extractFalOutputValues({ seed: 1, timings: { total: 2 } }, 'audio')).toThrow(
        'fal.ai returned no output files'
      );
    });
  });
});
