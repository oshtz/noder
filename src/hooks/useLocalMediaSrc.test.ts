import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { configure, renderHook, waitFor, act } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import {
  clearLocalMediaCache,
  isDisplayableUrl,
  useLocalMediaSrc,
  useMediaSrc,
} from './useLocalMediaSrc';

// Under a full-suite run the workers are busy and the default 1 s wait of findBy/waitFor
// is not always enough; give asynchronous assertions more room.
configure({ asyncUtilTimeout: 4000 });

const dataUrlFor = (path: string): string => `data:image/png;base64,${btoa(path)}`;

const readCalls = (): string[] =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command === 'read_file_as_base64')
    .map(([, args]) => (args as { filePath: string }).filePath);

const mount = (value: string | null | undefined) =>
  renderHook((props: { value: string | null | undefined }) => useLocalMediaSrc(props.value), {
    initialProps: { value },
  });

/** Mount a path, wait until it is shown, and unmount again. */
const show = async (path: string): Promise<void> => {
  const { result, unmount } = mount(path);
  await waitFor(() => expect(result.current.src).toBe(dataUrlFor(path)));
  unmount();
};

beforeEach(() => {
  clearLocalMediaCache();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) =>
    command === 'read_file_as_base64' ? dataUrlFor((args as { filePath: string }).filePath) : null
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('isDisplayableUrl', () => {
  it.each([
    'https://cdn.example/a.png',
    'http://localhost:1420/a.png',
    'HTTPS://CDN.EXAMPLE/A.PNG',
    'data:image/png;base64,AAAA',
    'blob:http://localhost/1234',
  ])('%s can be shown as it is', (value) => {
    expect(isDisplayableUrl(value)).toBe(true);
  });

  it.each([
    '/Users/someone/pic.png',
    'C:\\Users\\someone\\pic.png',
    'file:///Users/someone/pic.png',
    'pic.png',
    '',
    ' https://cdn.example/a.png',
  ])('"%s" cannot', (value) => {
    expect(isDisplayableUrl(value)).toBe(false);
  });
});

describe('useLocalMediaSrc', () => {
  it.each([null, undefined, ''])('has nothing to show for %j and reads no file', (value) => {
    const { result } = mount(value);

    expect(result.current).toEqual({ src: null, isLoading: false, failed: false });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['https://cdn.example/a.png', 'data:image/png;base64,AAAA', 'blob:http://localhost/1'])(
    'uses %s directly, without reading a file',
    (value) => {
      const { result } = mount(value);

      expect(result.current).toEqual({ src: value, isLoading: false, failed: false });
      expect(invoke).not.toHaveBeenCalled();
    }
  );

  it('reads a file on this machine into a data URL', async () => {
    const path = '/Users/someone/noder/frame.png';
    const { result } = mount(path);

    expect(result.current).toEqual({ src: null, isLoading: true, failed: false });

    await waitFor(() =>
      expect(result.current).toEqual({ src: dataUrlFor(path), isLoading: false, failed: false })
    );
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('read_file_as_base64', { filePath: path });
  });

  it('reports a file that cannot be read as failed, not as loading', async () => {
    vi.mocked(invoke).mockRejectedValue(new Error('No such file'));
    const { result } = mount('/gone.png');

    await waitFor(() =>
      expect(result.current).toEqual({ src: null, isLoading: false, failed: true })
    );
  });

  it('does not read the same file twice', async () => {
    const path = '/Users/someone/clip.mp4';
    await show(path);
    expect(readCalls()).toEqual([path]);

    const second = mount(path);
    await waitFor(() => expect(second.result.current.src).toBe(dataUrlFor(path)));

    expect(readCalls()).toEqual([path]);
  });

  it('tries again after a failed read', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error('busy'));
    const first = mount('/a.png');
    await waitFor(() => expect(first.result.current.failed).toBe(true));
    first.unmount();

    const second = mount('/a.png');
    await waitFor(() => expect(second.result.current.src).toBe(dataUrlFor('/a.png')));

    expect(readCalls()).toEqual(['/a.png', '/a.png']);
  });

  it('forgets everything when the cache is cleared', async () => {
    await show('/a.png');
    clearLocalMediaCache();
    await show('/a.png');

    expect(readCalls()).toEqual(['/a.png', '/a.png']);
  });

  it('loads the new file when the value changes, without showing the old one meanwhile', async () => {
    const { result, rerender } = mount('/a.png');
    await waitFor(() => expect(result.current.src).toBe(dataUrlFor('/a.png')));

    rerender({ value: '/b.png' });
    expect(result.current).toEqual({ src: null, isLoading: true, failed: false });

    await waitFor(() =>
      expect(result.current).toEqual({
        src: dataUrlFor('/b.png'),
        isLoading: false,
        failed: false,
      })
    );
  });

  it('switches from a file to a URL and to nothing without loading', async () => {
    const { result, rerender } = mount('/a.png');
    await waitFor(() => expect(result.current.src).toBe(dataUrlFor('/a.png')));

    rerender({ value: 'https://cdn.example/b.png' });
    expect(result.current).toEqual({
      src: 'https://cdn.example/b.png',
      isLoading: false,
      failed: false,
    });

    rerender({ value: null });
    expect(result.current).toEqual({ src: null, isLoading: false, failed: false });
    expect(readCalls()).toEqual(['/a.png']);
  });

  it('a slow read of a file that is no longer shown does not replace the current one', async () => {
    const pending: Record<string, (src: string) => void> = {};
    vi.mocked(invoke).mockImplementation(
      (_command: string, args?: unknown) =>
        new Promise((resolve) => {
          pending[(args as { filePath: string }).filePath] = resolve as (src: string) => void;
        })
    );

    const { result, rerender } = mount('/slow.png');
    rerender({ value: '/fast.png' });

    await act(async () => {
      pending['/fast.png']?.('data:image/png;base64,FAST');
    });
    expect(result.current.src).toBe('data:image/png;base64,FAST');

    await act(async () => {
      pending['/slow.png']?.('data:image/png;base64,SLOW');
    });
    expect(result.current).toEqual({
      src: 'data:image/png;base64,FAST',
      isLoading: false,
      failed: false,
    });
  });

  it('does not update after the component is gone', async () => {
    let resolveRead: (src: string) => void = () => {};
    vi.mocked(invoke).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRead = resolve as (src: string) => void;
        })
    );
    const { result, unmount } = mount('/a.png');
    unmount();

    await act(async () => {
      resolveRead('data:image/png;base64,LATE');
    });

    expect(result.current).toEqual({ src: null, isLoading: true, failed: false });
  });

  describe('memory', () => {
    const paths = Array.from({ length: 13 }, (_, index) => `/media/file-${index + 1}.png`);
    const [first, second] = paths as [string, string];
    const thirteenth = paths[12] as string;

    it('keeps twelve files and reads the oldest again once a thirteenth was shown', async () => {
      for (const path of paths) await show(path);
      expect(readCalls()).toEqual(paths);

      // The 2nd to 13th are still remembered...
      await show(thirteenth);
      await show(second);
      expect(readCalls()).toEqual(paths);

      // ...the first is not.
      await show(first);
      expect(readCalls()).toEqual([...paths, first]);
    });

    // Suspected source bug: a cache hit does not count as "shown" (the entry keeps its
    // old place), so the file in view most recently is evicted first.
    it('keeps a file that was shown again recently (the cache is "most recently shown")', async () => {
      for (const path of paths.slice(0, 12)) await show(path);
      await show(first); // from memory: now the most recently shown
      await show(thirteenth); // a 13th file pushes one out

      await show(first);

      expect(readCalls()).toEqual(paths);
    });
  });
});

describe('reads of one file', () => {
  it('two views asking for the same file at once share one read', async () => {
    const first = mount('/clip.mp4');
    const second = mount('/clip.mp4');

    await waitFor(() => expect(first.result.current.src).toBe(dataUrlFor('/clip.mp4')));
    await waitFor(() => expect(second.result.current.src).toBe(dataUrlFor('/clip.mp4')));
    expect(readCalls()).toEqual(['/clip.mp4']);
  });

  it('stops keeping large files once about 120 MB are cached, oldest first', async () => {
    const big = (path: string): string => `${dataUrlFor(path)}${'A'.repeat(50_000_000)}`;
    vi.mocked(invoke).mockImplementation(async (_command: string, args?: unknown) =>
      big((args as { filePath: string }).filePath)
    );
    for (const path of ['/1.mp4', '/2.mp4', '/3.mp4']) {
      const { result, unmount } = mount(path);
      await waitFor(() => expect(result.current.src).toBe(big(path)));
      unmount();
    }
    expect(readCalls()).toEqual(['/1.mp4', '/2.mp4', '/3.mp4']);

    // 150 MB was too much: the first went, the last two stayed.
    await showWith('/2.mp4', big);
    await showWith('/3.mp4', big);
    expect(readCalls()).toHaveLength(3);
    await showWith('/1.mp4', big);
    expect(readCalls()).toEqual(['/1.mp4', '/2.mp4', '/3.mp4', '/1.mp4']);
  });
});

async function showWith(path: string, srcFor: (path: string) => string): Promise<void> {
  const { result, unmount } = mount(path);
  await waitFor(() => expect(result.current.src).toBe(srcFor(path)));
  unmount();
}

describe('useMediaSrc', () => {
  const mountWith = (source: string | null, fallback?: string | null) =>
    renderHook(() => useMediaSrc(source, fallback));

  it('shows the saved copy when it can be read', async () => {
    const { result } = mountWith('/dl/a.mp4', 'https://cdn/a.mp4');

    await waitFor(() => expect(result.current.src).toBe(dataUrlFor('/dl/a.mp4')));
  });

  it('falls back to the URL when the copy cannot be read', async () => {
    vi.mocked(invoke).mockRejectedValue(new Error('No such file'));
    const { result } = mountWith('/dl/a.mp4', 'https://cdn/a.mp4');

    await waitFor(() =>
      expect(result.current).toEqual({ src: 'https://cdn/a.mp4', isLoading: false, failed: false })
    );
  });

  it('reports the failure when there is no URL to fall back to', async () => {
    vi.mocked(invoke).mockRejectedValue(new Error('No such file'));
    const { result } = mountWith('/dl/a.mp4', '/other/a.mp4');

    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.src).toBeNull();
  });

  it('uses a URL source as it is', () => {
    const { result } = mountWith('https://cdn/a.mp4', 'https://cdn/a.mp4');

    expect(result.current.src).toBe('https://cdn/a.mp4');
    expect(invoke).not.toHaveBeenCalled();
  });
});
