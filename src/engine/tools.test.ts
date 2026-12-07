import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  ADD_AUDIO_TYPE,
  EXTRACT_FRAME_TYPE,
  JOIN_CLIPS_TYPE,
  TOOL_DEFINITIONS,
  TOOL_NODE_TYPES,
  TRIM_CLIP_TYPE,
  buildToolJobs,
  isToolNode,
  numberFilename,
  readAllLocal,
  runToolJob,
  toLocalReadable,
} from './tools';
import type { NodeInputItem } from './values';

// `invoke` is mocked globally in src/test-setup.js.
const mockInvoke = vi.mocked(invoke);

const video = (value: string, extra: Partial<NodeInputItem> = {}): NodeInputItem => ({
  type: 'video',
  value,
  ...extra,
});
const audio = (value: string, extra: Partial<NodeInputItem> = {}): NodeInputItem => ({
  type: 'audio',
  value,
  ...extra,
});
const videoList = (values: string[], extra: Partial<NodeInputItem> = {}): NodeInputItem => ({
  type: 'video',
  value: values[0],
  values,
  isList: true,
  ...extra,
});

beforeEach(() => {
  mockInvoke.mockReset();
});

describe('tool definitions', () => {
  it('maps each tool node type to its desktop command and output type', () => {
    expect(
      Object.values(TOOL_DEFINITIONS).map(({ type, command, outputType }) => ({
        type,
        command,
        outputType,
      }))
    ).toEqual([
      { type: 'extract-frame', command: 'media_extract_frame', outputType: 'image' },
      { type: 'join-clips', command: 'media_join', outputType: 'video' },
      { type: 'add-audio', command: 'media_add_audio', outputType: 'video' },
      { type: 'trim-clip', command: 'media_trim', outputType: 'video' },
    ]);
  });

  it('recognises tool nodes', () => {
    expect([...TOOL_NODE_TYPES].sort()).toEqual([
      'add-audio',
      'extract-frame',
      'join-clips',
      'trim-clip',
    ]);
    for (const type of [EXTRACT_FRAME_TYPE, JOIN_CLIPS_TYPE, ADD_AUDIO_TYPE, TRIM_CLIP_TYPE]) {
      expect(isToolNode({ type })).toBe(true);
    }
    for (const type of ['video', 'image', 'media', 'save-media', 'list', 'element', '']) {
      expect(isToolNode({ type })).toBe(false);
    }
    expect(isToolNode({})).toBe(false);
  });
});

describe('toLocalReadable', () => {
  it('prefers the file on this machine', () => {
    expect(
      toLocalReadable({
        value: 'https://api.replicate.com/v1/files/abc',
        portableValue: 'data:video/mp4;base64,AAA',
        localValue: '/clips/a.mp4',
        metadata: { localPath: '/other/b.mp4' },
      })
    ).toBe('/clips/a.mp4');
  });

  it('uses the local path a media node recorded', () => {
    expect(
      toLocalReadable({
        value: 'https://api.replicate.com/v1/files/abc',
        portableValue: 'data:video/mp4;base64,AAA',
        metadata: { localPath: '/media/clip.mp4' },
      })
    ).toBe('/media/clip.mp4');
  });

  it('uses the portable URL when there is no local file', () => {
    expect(
      toLocalReadable({
        value: 'https://api.replicate.com/v1/files/abc',
        portableValue: 'https://cdn.example.com/clip.mp4',
      })
    ).toBe('https://cdn.example.com/clip.mp4');
    expect(
      toLocalReadable({ value: 'replicate-file', portableValue: 'data:video/mp4;base64,AAA' })
    ).toBe('data:video/mp4;base64,AAA');
  });

  it('ignores a portable value that is neither an http nor a data URL', () => {
    expect(toLocalReadable({ value: 'https://example.com/a.mp4', portableValue: 'blob:xyz' })).toBe(
      'https://example.com/a.mp4'
    );
  });

  it('falls back to the value, trimmed', () => {
    expect(toLocalReadable({ value: '  https://example.com/a.mp4 ' })).toBe(
      'https://example.com/a.mp4'
    );
  });

  it('is empty for missing, blank or non-text values', () => {
    expect(toLocalReadable({})).toBe('');
    expect(toLocalReadable({ value: '   ', localValue: ' ' })).toBe('');
    expect(toLocalReadable({ value: 42, localValue: null })).toBe('');
  });
});

describe('readAllLocal', () => {
  it('returns the single readable form of a plain input', () => {
    expect(
      readAllLocal(video('https://example.com/a.mp4', { localValue: '/clips/a.mp4' }))
    ).toEqual(['/clips/a.mp4']);
  });

  it('returns nothing for an input without a value', () => {
    expect(readAllLocal({ type: 'video', value: '' })).toEqual([]);
  });

  it('returns every item of a list, each in its own best form', () => {
    expect(
      readAllLocal(
        videoList(['https://r/1.mp4', 'https://r/2.mp4', 'https://r/3.mp4', ''], {
          localValues: ['/clips/1.mp4', null, undefined, undefined],
          portableValues: ['data:1', 'https://cdn/2.mp4', 'not-a-url', undefined],
        })
      )
    ).toEqual(['/clips/1.mp4', 'https://cdn/2.mp4', 'https://r/3.mp4']);
  });

  it('does not use the list’s own local path for every item', () => {
    expect(
      readAllLocal(
        videoList(['https://r/1.mp4', 'https://r/2.mp4'], {
          localValue: '/clips/1.mp4',
          metadata: { localPath: '/clips/1.mp4' },
        })
      )
    ).toEqual(['https://r/1.mp4', 'https://r/2.mp4']);
  });

  it('returns only the selected value of a multi-result input, not its variants', () => {
    expect(
      readAllLocal({
        type: 'video',
        value: 'https://r/b.mp4',
        values: ['https://r/a.mp4', 'https://r/b.mp4'],
      })
    ).toEqual(['https://r/b.mp4']);
  });
});

describe('numberFilename', () => {
  it('numbers a file name before its extension, starting at 1', () => {
    expect(numberFilename('clip.mp4', 0)).toBe('clip-1.mp4');
    expect(numberFilename('clip.mp4', 1)).toBe('clip-2.mp4');
    expect(numberFilename('clip.mp4', 11)).toBe('clip-12.mp4');
  });

  it('only treats the last dot as the extension', () => {
    expect(numberFilename('my.final.cut.mov', 2)).toBe('my.final.cut-3.mov');
  });

  it('appends the number to a name without an extension', () => {
    expect(numberFilename('clip', 0)).toBe('clip-1');
    expect(numberFilename('.hidden', 0)).toBe('.hidden-1');
  });

  it('trims the name', () => {
    expect(numberFilename('  clip.mp4  ', 0)).toBe('clip-1.mp4');
  });

  it('is empty when there is no name to number', () => {
    expect(numberFilename('', 0)).toBe('');
    expect(numberFilename('   ', 3)).toBe('');
    expect(numberFilename(undefined, 0)).toBe('');
    expect(numberFilename(7, 0)).toBe('');
  });
});

describe('buildToolJobs', () => {
  describe('extract-frame', () => {
    it('takes the last frame by default', () => {
      expect(
        buildToolJobs({ type: 'extract-frame' }, { in: video('https://example.com/a.mp4') })
      ).toEqual({
        isList: false,
        jobs: [
          {
            command: 'media_extract_frame',
            request: {
              input: 'https://example.com/a.mp4',
              position: 'last',
              timeSeconds: null,
              outputFolder: null,
              filename: null,
            },
          },
        ],
      });
    });

    it('takes the first frame when asked, and ignores a leftover time', () => {
      const { jobs } = buildToolJobs(
        { type: 'extract-frame', data: { position: 'first', timeSeconds: 3 } },
        { in: video('/clips/a.mp4') }
      );

      expect(jobs[0].request).toMatchObject({ position: 'first', timeSeconds: null });
    });

    it('sends the time when the frame is picked by time', () => {
      const { jobs } = buildToolJobs(
        { type: 'extract-frame', data: { position: 'time', timeSeconds: 2.5 } },
        { in: video('/clips/a.mp4') }
      );

      expect(jobs[0].request).toMatchObject({ timeSeconds: 2.5 });
    });

    it('accepts time 0 and drops a negative or non-numeric time', () => {
      const timeOf = (timeSeconds: unknown): unknown =>
        buildToolJobs(
          { type: 'extract-frame', data: { position: 'time', timeSeconds } },
          { in: video('/clips/a.mp4') }
        ).jobs[0].request.timeSeconds;

      expect(timeOf(0)).toBe(0);
      expect(timeOf(-1)).toBeNull();
      expect(timeOf(Number.NaN)).toBeNull();
      expect(timeOf(Number.POSITIVE_INFINITY)).toBeNull();
      expect(timeOf(undefined)).toBeNull();
    });

    it('reads the local copy of the clip and passes the folder and file name, trimmed', () => {
      const { jobs } = buildToolJobs(
        {
          type: 'extract-frame',
          data: { destinationFolder: ' /exports ', filename: ' frame.png ' },
        },
        {
          in: video('https://api.replicate.com/v1/files/abc', {
            metadata: { localPath: '/media/clip.mp4' },
          }),
        }
      );

      expect(jobs[0].request).toEqual({
        input: '/media/clip.mp4',
        position: 'last',
        timeSeconds: null,
        outputFolder: '/exports',
        filename: 'frame.png',
      });
    });

    it('fails without a video', () => {
      expect(() => buildToolJobs({ type: 'extract-frame' }, {})).toThrow(
        'Extract Frame: connect a video.'
      );
      expect(() =>
        buildToolJobs({ type: 'extract-frame' }, { in: { type: 'image', value: 'a.png' } })
      ).toThrow('Extract Frame: connect a video.');
    });

    it('does not read a chip as a video', () => {
      expect(() =>
        buildToolJobs({ type: 'extract-frame' }, { in: video('/clips/a.mp4', { isChip: true }) })
      ).toThrow('Extract Frame: connect a video.');
    });

    it('runs once per clip of a list and numbers the file names', () => {
      const result = buildToolJobs(
        { type: 'extract-frame', data: { filename: 'frame.png', destinationFolder: '/exports' } },
        {
          in: videoList(['https://r/1.mp4', 'https://r/2.mp4', 'https://r/3.mp4'], {
            localValues: ['/clips/1.mp4', '/clips/2.mp4', '/clips/3.mp4'],
          }),
        }
      );

      expect(result.isList).toBe(true);
      expect(result.jobs.map((job) => job.command)).toEqual([
        'media_extract_frame',
        'media_extract_frame',
        'media_extract_frame',
      ]);
      expect(result.jobs.map((job) => job.request)).toEqual([
        {
          input: '/clips/1.mp4',
          position: 'last',
          timeSeconds: null,
          outputFolder: '/exports',
          filename: 'frame-1.png',
        },
        {
          input: '/clips/2.mp4',
          position: 'last',
          timeSeconds: null,
          outputFolder: '/exports',
          filename: 'frame-2.png',
        },
        {
          input: '/clips/3.mp4',
          position: 'last',
          timeSeconds: null,
          outputFolder: '/exports',
          filename: 'frame-3.png',
        },
      ]);
    });

    it('leaves the file name out for a list when none is set', () => {
      const { jobs } = buildToolJobs(
        { type: 'extract-frame' },
        { in: videoList(['/clips/1.mp4', '/clips/2.mp4']) }
      );

      expect(jobs.map((job) => job.request.filename)).toEqual([null, null]);
    });

    it('treats a list of one clip as a list', () => {
      const result = buildToolJobs({ type: 'extract-frame' }, { in: videoList(['/clips/1.mp4']) });

      expect(result.isList).toBe(true);
      expect(result.jobs).toHaveLength(1);
    });
  });

  describe('trim-clip', () => {
    it('starts at 0 and keeps the rest of the clip by default', () => {
      expect(buildToolJobs({ type: 'trim-clip' }, { in: video('/clips/a.mp4') })).toEqual({
        isList: false,
        jobs: [
          {
            command: 'media_trim',
            request: {
              input: '/clips/a.mp4',
              startSeconds: 0,
              durationSeconds: null,
              outputFolder: null,
              filename: null,
            },
          },
        ],
      });
    });

    it('sends the start and the length', () => {
      const { jobs } = buildToolJobs(
        { type: 'trim-clip', data: { startSeconds: 1.5, durationSeconds: 4 } },
        { in: video('/clips/a.mp4') }
      );

      expect(jobs[0].request).toMatchObject({ startSeconds: 1.5, durationSeconds: 4 });
    });

    it('treats a length of 0 as "to the end" and a negative start as 0', () => {
      const { jobs } = buildToolJobs(
        { type: 'trim-clip', data: { startSeconds: -2, durationSeconds: 0 } },
        { in: video('/clips/a.mp4') }
      );

      expect(jobs[0].request).toMatchObject({ startSeconds: 0, durationSeconds: null });
    });

    it('fails without a video', () => {
      expect(() => buildToolJobs({ type: 'trim-clip' }, {})).toThrow('Trim Clip: connect a video.');
    });

    it('runs once per clip of a list', () => {
      const result = buildToolJobs(
        { type: 'trim-clip', data: { durationSeconds: 2, filename: 'cut' } },
        { in: videoList(['/clips/1.mp4', '/clips/2.mp4']) }
      );

      expect(result.isList).toBe(true);
      expect(result.jobs.map((job) => job.request)).toEqual([
        {
          input: '/clips/1.mp4',
          startSeconds: 0,
          durationSeconds: 2,
          outputFolder: null,
          filename: 'cut-1',
        },
        {
          input: '/clips/2.mp4',
          startSeconds: 0,
          durationSeconds: 2,
          outputFolder: null,
          filename: 'cut-2',
        },
      ]);
    });
  });

  describe('add-audio', () => {
    it('replaces the clip’s sound with the connected track by default', () => {
      expect(
        buildToolJobs(
          { type: 'add-audio' },
          {
            in: video('/clips/a.mp4'),
            'audio-in': audio('https://example.com/voice.mp3'),
          }
        )
      ).toEqual({
        isList: false,
        jobs: [
          {
            command: 'media_add_audio',
            request: {
              video: '/clips/a.mp4',
              audio: 'https://example.com/voice.mp3',
              mode: 'replace',
              outputFolder: null,
              filename: null,
            },
          },
        ],
      });
    });

    it('mixes when asked and falls back to replace for an unknown mode', () => {
      const modeOf = (mode: unknown): unknown =>
        buildToolJobs(
          { type: 'add-audio', data: { mode } },
          { in: video('/clips/a.mp4'), 'audio-in': audio('/audio/voice.mp3') }
        ).jobs[0].request.mode;

      expect(modeOf('mix')).toBe('mix');
      expect(modeOf('replace')).toBe('replace');
      expect(modeOf('duck')).toBe('replace');
    });

    it('finds the video and the audio whatever handle they arrive on', () => {
      const { jobs } = buildToolJobs(
        { type: 'add-audio' },
        { in: [audio('/audio/voice.mp3'), video('/clips/a.mp4')] }
      );

      expect(jobs[0].request).toMatchObject({ video: '/clips/a.mp4', audio: '/audio/voice.mp3' });
    });

    it('fails without a video, then without audio', () => {
      expect(() =>
        buildToolJobs({ type: 'add-audio' }, { 'audio-in': audio('/audio/voice.mp3') })
      ).toThrow('Add Audio: connect a video.');
      expect(() => buildToolJobs({ type: 'add-audio' }, { in: video('/clips/a.mp4') })).toThrow(
        'Add Audio: connect an audio track.'
      );
    });

    it('puts one track on every clip of a list', () => {
      const result = buildToolJobs(
        { type: 'add-audio', data: { filename: 'scored.mp4' } },
        {
          in: videoList(['/clips/1.mp4', '/clips/2.mp4']),
          'audio-in': audio('/audio/music.mp3'),
        }
      );

      expect(result.isList).toBe(true);
      expect(result.jobs.map((job) => job.request)).toEqual([
        {
          video: '/clips/1.mp4',
          audio: '/audio/music.mp3',
          mode: 'replace',
          outputFolder: null,
          filename: 'scored-1.mp4',
        },
        {
          video: '/clips/2.mp4',
          audio: '/audio/music.mp3',
          mode: 'replace',
          outputFolder: null,
          filename: 'scored-2.mp4',
        },
      ]);
    });

    it('pairs a list of clips with a list of tracks by position', () => {
      const { jobs } = buildToolJobs(
        { type: 'add-audio' },
        {
          in: videoList(['/clips/1.mp4', '/clips/2.mp4', '/clips/3.mp4']),
          'audio-in': {
            type: 'audio',
            value: '/audio/1.mp3',
            values: ['/audio/1.mp3', '/audio/2.mp3'],
            isList: true,
          },
        }
      );

      expect(jobs.map((job) => [job.request.video, job.request.audio])).toEqual([
        ['/clips/1.mp4', '/audio/1.mp3'],
        ['/clips/2.mp4', '/audio/2.mp3'],
        ['/clips/3.mp4', '/audio/2.mp3'],
      ]);
    });
  });

  describe('join-clips', () => {
    it('joins every connected clip in one job', () => {
      expect(
        buildToolJobs(
          { type: 'join-clips', data: { destinationFolder: '/exports', filename: 'final.mp4' } },
          { in: [video('/clips/a.mp4'), video('/clips/b.mp4')] }
        )
      ).toEqual({
        isList: false,
        jobs: [
          {
            command: 'media_join',
            request: {
              inputs: ['/clips/a.mp4', '/clips/b.mp4'],
              outputFolder: '/exports',
              filename: 'final.mp4',
            },
          },
        ],
      });
    });

    it('consumes a whole list as one job, without numbering the file name', () => {
      const result = buildToolJobs(
        { type: 'join-clips', data: { filename: 'final.mp4' } },
        {
          in: videoList(['https://r/1.mp4', 'https://r/2.mp4', 'https://r/3.mp4'], {
            localValues: ['/clips/1.mp4', '/clips/2.mp4', '/clips/3.mp4'],
          }),
        }
      );

      expect(result.isList).toBe(false);
      expect(result.jobs).toHaveLength(1);
      expect(result.jobs[0].request).toEqual({
        inputs: ['/clips/1.mp4', '/clips/2.mp4', '/clips/3.mp4'],
        outputFolder: null,
        filename: 'final.mp4',
      });
    });

    it('joins a list and single clips together', () => {
      const { jobs } = buildToolJobs(
        { type: 'join-clips' },
        { in: [video('/clips/intro.mp4'), videoList(['/clips/1.mp4', '/clips/2.mp4'])] }
      );

      expect(jobs[0].request.inputs).toEqual(['/clips/intro.mp4', '/clips/1.mp4', '/clips/2.mp4']);
    });

    it('keeps the connection order when no order is given', () => {
      const { jobs } = buildToolJobs(
        { type: 'join-clips' },
        {
          in: [
            video('/clips/c.mp4', { sourceNode: 'c' }),
            video('/clips/a.mp4', { sourceNode: 'a' }),
            video('/clips/b.mp4', { sourceNode: 'b' }),
          ],
        }
      );

      expect(jobs[0].request.inputs).toEqual(['/clips/c.mp4', '/clips/a.mp4', '/clips/b.mp4']);
    });

    it('orders clips by the order callback of their source node', () => {
      const order = vi.fn(
        (id: string | undefined) => ({ top: 1, middle: 2, bottom: 3 })[id ?? ''] ?? 0
      );

      const { jobs } = buildToolJobs(
        { type: 'join-clips' },
        {
          in: [
            video('/clips/bottom.mp4', { sourceNode: 'bottom' }),
            video('/clips/top.mp4', { sourceNode: 'top' }),
            video('/clips/middle.mp4', { sourceNode: 'middle' }),
          ],
        },
        order
      );

      expect(jobs[0].request.inputs).toEqual([
        '/clips/top.mp4',
        '/clips/middle.mp4',
        '/clips/bottom.mp4',
      ]);
      expect(order).toHaveBeenCalledWith('top');
    });

    it('keeps the items of one list in order and sorts whole sources among each other', () => {
      const order = (id: string | undefined): number =>
        id === 'outro' ? 2 : id === 'shots' ? 1 : 0;

      const { jobs } = buildToolJobs(
        { type: 'join-clips' },
        {
          in: [
            video('/clips/outro.mp4', { sourceNode: 'outro' }),
            videoList(['/clips/2.mp4', '/clips/1.mp4'], { sourceNode: 'shots' }),
          ],
        },
        order
      );

      expect(jobs[0].request.inputs).toEqual(['/clips/2.mp4', '/clips/1.mp4', '/clips/outro.mp4']);
    });

    it('keeps the connection order of clips whose sources tie', () => {
      const { jobs } = buildToolJobs(
        { type: 'join-clips' },
        { in: [video('/clips/b.mp4'), video('/clips/a.mp4')] },
        () => 0
      );

      expect(jobs[0].request.inputs).toEqual(['/clips/b.mp4', '/clips/a.mp4']);
    });

    it('ignores inputs that are not video, and chips', () => {
      const { jobs } = buildToolJobs(
        { type: 'join-clips' },
        {
          in: [
            video('/clips/a.mp4'),
            audio('/audio/voice.mp3'),
            { type: 'image', value: '/img/a.png' },
            video('/clips/chip.mp4', { isChip: true }),
            video('/clips/b.mp4'),
          ],
        }
      );

      expect(jobs[0].request.inputs).toEqual(['/clips/a.mp4', '/clips/b.mp4']);
    });

    it('needs at least two clips', () => {
      expect(() => buildToolJobs({ type: 'join-clips' }, {})).toThrow(
        'Join Clips: connect at least two clips.'
      );
      expect(() => buildToolJobs({ type: 'join-clips' }, { in: video('/clips/a.mp4') })).toThrow(
        'Join Clips: connect at least two clips.'
      );
      expect(() =>
        buildToolJobs({ type: 'join-clips' }, { in: videoList(['/clips/a.mp4', '']) })
      ).toThrow('Join Clips: connect at least two clips.');
    });
  });
});

describe('runToolJob', () => {
  it('invokes the job’s command with its request and resolves to the written path', async () => {
    mockInvoke.mockResolvedValue({ path: '/exports/frame.png' });
    const request = { input: '/clips/a.mp4', position: 'last' };

    await expect(runToolJob({ command: 'media_extract_frame', request })).resolves.toBe(
      '/exports/frame.png'
    );
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledWith('media_extract_frame', { request });
  });

  it('fails when the tool reports no file', async () => {
    for (const result of [undefined, null, {}, { path: '' }]) {
      mockInvoke.mockResolvedValueOnce(result);
      await expect(runToolJob({ command: 'media_join', request: {} })).rejects.toThrow(
        'The tool did not produce a file.'
      );
    }
  });

  it('passes on the error of the desktop side', async () => {
    mockInvoke.mockRejectedValue('ffmpeg was not found');

    await expect(runToolJob({ command: 'media_trim', request: {} })).rejects.toBe(
      'ffmpeg was not found'
    );
  });
});
