import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useSettingsStore } from '../stores/useSettingsStore';
import { publishLocalFile, publishLocalFiles, type ConsumerNeeds } from './localMedia';

// `invoke` is mocked globally in src/test-setup.js; uploads and file reads go
// through it, so nothing here touches the network or the disk.
const mockInvoke = vi.mocked(invoke);

const NOBODY: ConsumerNeeds = { replicate: false, portable: false };
const REPLICATE: ConsumerNeeds = { replicate: true, portable: false };
const PORTABLE: ConsumerNeeds = { replicate: false, portable: true };
const BOTH: ConsumerNeeds = { replicate: true, portable: true };

const uploadResponse = (id: string) => ({
  id,
  urls: { get: `https://api.replicate.com/v1/files/${id}` },
  content_type: 'image/png',
  size: 1024,
  expires_at: '2099-01-01T00:00:00Z',
});

/** Uploads get ids file-1, file-2, ...; reads return a data URL naming the file. */
const routeInvoke = (
  overrides: Record<string, (args: Record<string, unknown>) => unknown> = {}
) => {
  let uploads = 0;
  const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
    replicate_upload_file: () => uploadResponse(`file-${++uploads}`),
    read_file_as_base64: (args) => `data:image/png;base64,${String(args.filePath)}`,
    ...overrides,
  };
  mockInvoke.mockImplementation(async (command, args) => {
    if (!(command in handlers)) throw new Error(`Unexpected command: ${command}`);
    return handlers[command]((args || {}) as Record<string, unknown>);
  });
};

const invokeCalls = (command: string): unknown[] =>
  mockInvoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  mockInvoke.mockReset();
  routeInvoke();
  useSettingsStore.setState({ replicateApiKey: 'r8_test' });
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
  useSettingsStore.setState({ replicateApiKey: '' });
});

describe('publishLocalFile', () => {
  it('publishes nothing for an empty path', async () => {
    await expect(publishLocalFile('', 'image', BOTH)).resolves.toEqual({ value: '' });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('passes an http URL through as its own portable form', async () => {
    await expect(publishLocalFile('https://example.com/a.png', 'image', BOTH)).resolves.toEqual({
      value: 'https://example.com/a.png',
      portableValue: 'https://example.com/a.png',
    });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('passes a data URL through as its own portable form', async () => {
    await expect(publishLocalFile('data:image/png;base64,AAA', 'image', BOTH)).resolves.toEqual({
      value: 'data:image/png;base64,AAA',
      portableValue: 'data:image/png;base64,AAA',
    });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('only records the local path when no consumer needs the file', async () => {
    await expect(publishLocalFile('/out/frame.png', 'image', NOBODY)).resolves.toEqual({
      value: '/out/frame.png',
      localValue: '/out/frame.png',
    });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('uploads the file when a Replicate consumer needs it and a key is set', async () => {
    const published = await publishLocalFile('/out/frame.png', 'image', REPLICATE);

    expect(published).toEqual({
      value: 'https://api.replicate.com/v1/files/file-1',
      localValue: '/out/frame.png',
      upload: {
        url: 'https://api.replicate.com/v1/files/file-1',
        id: 'file-1',
        expiresAt: '2099-01-01T00:00:00Z',
      },
    });
    expect(invokeCalls('replicate_upload_file')).toEqual([
      { filePath: '/out/frame.png', filename: 'frame.png', contentType: 'image/png' },
    ]);
    // The upload is enough for Replicate: the file is not read as well.
    expect(invokeCalls('read_file_as_base64')).toEqual([]);
  });

  it('uploads a video with a video content type', async () => {
    await publishLocalFile('/out/clip.mp4', 'video', REPLICATE);

    expect(invokeCalls('replicate_upload_file')).toEqual([
      { filePath: '/out/clip.mp4', filename: 'clip.mp4', contentType: 'video/mp4' },
    ]);
  });

  it('does not upload when only non-Replicate consumers need the file', async () => {
    const published = await publishLocalFile('/out/frame.png', 'image', PORTABLE);

    expect(published).toEqual({
      value: '/out/frame.png',
      localValue: '/out/frame.png',
      portableValue: 'data:image/png;base64,/out/frame.png',
    });
    expect(invokeCalls('replicate_upload_file')).toEqual([]);
    expect(invokeCalls('read_file_as_base64')).toEqual([{ filePath: '/out/frame.png' }]);
  });

  it('uploads and reads the file when both kinds of consumer need it', async () => {
    const published = await publishLocalFile('/out/frame.png', 'image', BOTH);

    expect(published).toMatchObject({
      value: 'https://api.replicate.com/v1/files/file-1',
      localValue: '/out/frame.png',
      portableValue: 'data:image/png;base64,/out/frame.png',
    });
    expect(invokeCalls('replicate_upload_file')).toHaveLength(1);
    expect(invokeCalls('read_file_as_base64')).toHaveLength(1);
  });

  it('does not upload without a Replicate key and falls back to a data URL', async () => {
    useSettingsStore.setState({ replicateApiKey: '' });

    const published = await publishLocalFile('/out/frame.png', 'image', REPLICATE);

    expect(published).toEqual({
      value: '/out/frame.png',
      localValue: '/out/frame.png',
      portableValue: 'data:image/png;base64,/out/frame.png',
    });
    expect(invokeCalls('replicate_upload_file')).toEqual([]);
  });

  it('falls back to a data URL when the upload fails', async () => {
    routeInvoke({
      replicate_upload_file: () => {
        throw new Error('upload refused');
      },
    });

    const published = await publishLocalFile('/out/frame.png', 'image', REPLICATE);

    expect(published).toEqual({
      value: '/out/frame.png',
      localValue: '/out/frame.png',
      portableValue: 'data:image/png;base64,/out/frame.png',
    });
    expect(published.upload).toBeUndefined();
  });

  it('still publishes the path when the file cannot be read', async () => {
    routeInvoke({
      read_file_as_base64: () => {
        throw new Error('file is gone');
      },
    });

    await expect(publishLocalFile('/out/frame.png', 'image', PORTABLE)).resolves.toEqual({
      value: '/out/frame.png',
      localValue: '/out/frame.png',
    });
  });

  describe('upload cache', () => {
    it('reuses an earlier upload of the same file instead of uploading again', async () => {
      const published = await publishLocalFile('/out/frame.png', 'image', REPLICATE, {
        '/out/frame.png': {
          url: 'https://api.replicate.com/v1/files/earlier',
          id: 'earlier',
          expiresAt: '2099-01-01T00:00:00Z',
        },
      });

      expect(published).toEqual({
        value: 'https://api.replicate.com/v1/files/earlier',
        localValue: '/out/frame.png',
      });
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('reuses an earlier upload that has no expiry', async () => {
      const published = await publishLocalFile('/out/frame.png', 'image', REPLICATE, {
        '/out/frame.png': { url: 'https://api.replicate.com/v1/files/earlier' },
      });

      expect(published.value).toBe('https://api.replicate.com/v1/files/earlier');
      expect(invokeCalls('replicate_upload_file')).toEqual([]);
    });

    it('uploads again when the earlier upload has expired', async () => {
      const published = await publishLocalFile('/out/frame.png', 'image', REPLICATE, {
        '/out/frame.png': {
          url: 'https://api.replicate.com/v1/files/old',
          id: 'old',
          expiresAt: '2000-01-01T00:00:00Z',
        },
      });

      expect(published.value).toBe('https://api.replicate.com/v1/files/file-1');
      expect(published.upload).toEqual({
        url: 'https://api.replicate.com/v1/files/file-1',
        id: 'file-1',
        expiresAt: '2099-01-01T00:00:00Z',
      });
    });

    it('does not use the upload of another file', async () => {
      const published = await publishLocalFile('/out/frame.png', 'image', REPLICATE, {
        '/out/other.png': { url: 'https://api.replicate.com/v1/files/other', id: 'other' },
      });

      expect(published.value).toBe('https://api.replicate.com/v1/files/file-1');
      expect(invokeCalls('replicate_upload_file')).toHaveLength(1);
    });

    it('ignores the cache when no Replicate consumer needs the file', async () => {
      const published = await publishLocalFile('/out/frame.png', 'image', PORTABLE, {
        '/out/frame.png': { url: 'https://api.replicate.com/v1/files/earlier', id: 'earlier' },
      });

      expect(published.value).toBe('/out/frame.png');
    });

    it('also reads the file for other providers when the upload is reused', async () => {
      const published = await publishLocalFile('/out/frame.png', 'image', BOTH, {
        '/out/frame.png': { url: 'https://api.replicate.com/v1/files/earlier', id: 'earlier' },
      });

      expect(published).toEqual({
        value: 'https://api.replicate.com/v1/files/earlier',
        localValue: '/out/frame.png',
        portableValue: 'data:image/png;base64,/out/frame.png',
      });
    });
  });
});

describe('publishLocalFiles', () => {
  it('publishes nothing for no files', async () => {
    await expect(publishLocalFiles([], 'image', BOTH)).resolves.toEqual({
      files: [],
      uploads: null,
    });
  });

  it('publishes every file in order and reports the uploads it made, by path', async () => {
    const { files, uploads } = await publishLocalFiles(
      ['/out/1.png', '/out/2.png'],
      'image',
      REPLICATE
    );

    expect(files.map((file) => file.value)).toEqual([
      'https://api.replicate.com/v1/files/file-1',
      'https://api.replicate.com/v1/files/file-2',
    ]);
    expect(files.map((file) => file.localValue)).toEqual(['/out/1.png', '/out/2.png']);
    expect(uploads).toEqual({
      '/out/1.png': {
        url: 'https://api.replicate.com/v1/files/file-1',
        id: 'file-1',
        expiresAt: '2099-01-01T00:00:00Z',
      },
      '/out/2.png': {
        url: 'https://api.replicate.com/v1/files/file-2',
        id: 'file-2',
        expiresAt: '2099-01-01T00:00:00Z',
      },
    });
  });

  it('reports no uploads when every file was already uploaded', async () => {
    const cache = {
      '/out/1.png': { url: 'https://api.replicate.com/v1/files/one', id: 'one' },
      '/out/2.png': { url: 'https://api.replicate.com/v1/files/two', id: 'two' },
    };

    const { files, uploads } = await publishLocalFiles(
      ['/out/1.png', '/out/2.png'],
      'image',
      REPLICATE,
      cache
    );

    expect(files.map((file) => file.value)).toEqual([
      'https://api.replicate.com/v1/files/one',
      'https://api.replicate.com/v1/files/two',
    ]);
    expect(uploads).toBeNull();
    expect(invokeCalls('replicate_upload_file')).toEqual([]);
  });

  it('reports no uploads when nothing had to be uploaded', async () => {
    const { files, uploads } = await publishLocalFiles(
      ['https://example.com/a.png', '/out/1.png'],
      'image',
      PORTABLE
    );

    expect(files).toEqual([
      { value: 'https://example.com/a.png', portableValue: 'https://example.com/a.png' },
      {
        value: '/out/1.png',
        localValue: '/out/1.png',
        portableValue: 'data:image/png;base64,/out/1.png',
      },
    ]);
    expect(uploads).toBeNull();
  });

  it('keeps earlier uploads of files still in use and drops the rest when a new upload is made', async () => {
    const cache = {
      '/out/1.png': { url: 'https://api.replicate.com/v1/files/one', id: 'one' },
      '/out/removed.png': { url: 'https://api.replicate.com/v1/files/removed', id: 'removed' },
    };

    const { files, uploads } = await publishLocalFiles(
      ['/out/1.png', '/out/new.png'],
      'image',
      REPLICATE,
      cache
    );

    expect(files.map((file) => file.value)).toEqual([
      'https://api.replicate.com/v1/files/one',
      'https://api.replicate.com/v1/files/file-1',
    ]);
    expect(uploads).toEqual({
      '/out/1.png': { url: 'https://api.replicate.com/v1/files/one', id: 'one' },
      '/out/new.png': {
        url: 'https://api.replicate.com/v1/files/file-1',
        id: 'file-1',
        expiresAt: '2099-01-01T00:00:00Z',
      },
    });
    expect(cache).toEqual({
      '/out/1.png': { url: 'https://api.replicate.com/v1/files/one', id: 'one' },
      '/out/removed.png': { url: 'https://api.replicate.com/v1/files/removed', id: 'removed' },
    });
  });

  it('replaces an expired upload with the new one', async () => {
    const { uploads } = await publishLocalFiles(['/out/1.png'], 'image', REPLICATE, {
      '/out/1.png': {
        url: 'https://api.replicate.com/v1/files/old',
        id: 'old',
        expiresAt: '2000-01-01T00:00:00Z',
      },
    });

    expect(uploads).toEqual({
      '/out/1.png': {
        url: 'https://api.replicate.com/v1/files/file-1',
        id: 'file-1',
        expiresAt: '2099-01-01T00:00:00Z',
      },
    });
  });

  it('carries on with the other files when one upload fails', async () => {
    let attempts = 0;
    routeInvoke({
      replicate_upload_file: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('upload refused');
        return uploadResponse('file-ok');
      },
    });

    const { files, uploads } = await publishLocalFiles(
      ['/out/1.png', '/out/2.png'],
      'image',
      REPLICATE
    );

    expect(files).toEqual([
      {
        value: '/out/1.png',
        localValue: '/out/1.png',
        portableValue: 'data:image/png;base64,/out/1.png',
      },
      {
        value: 'https://api.replicate.com/v1/files/file-ok',
        localValue: '/out/2.png',
        upload: {
          url: 'https://api.replicate.com/v1/files/file-ok',
          id: 'file-ok',
          expiresAt: '2099-01-01T00:00:00Z',
        },
      },
    ]);
    expect(uploads).toEqual({
      '/out/2.png': {
        url: 'https://api.replicate.com/v1/files/file-ok',
        id: 'file-ok',
        expiresAt: '2099-01-01T00:00:00Z',
      },
    });
  });
});
