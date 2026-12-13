import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { OutputStrip } from './OutputStrip';
import { clearLocalMediaCache } from '../hooks/useLocalMediaSrc';
import type { OutputItems } from '../hooks/useOutputItems';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const results = (overrides: Partial<OutputItems> = {}): OutputItems => {
  const items = overrides.items ?? ['https://cdn/a.png', 'https://cdn/b.png', 'https://cdn/c.png'];
  const sources = overrides.sources ?? items;
  const activeIndex = overrides.activeIndex ?? 0;
  return {
    items,
    sources,
    isList: false,
    activeIndex,
    activeValue: items[activeIndex] ?? null,
    activeSource: sources[activeIndex] ?? null,
    pick: vi.fn(),
    ...overrides,
  };
};

/** Files on this machine read as `data:file;base64,<path>`; paths under /gone fail. */
const srcOf = (path: string): string => `data:file;base64,${btoa(path)}`;

describe('OutputStrip', () => {
  beforeEach(() => {
    clearLocalMediaCache();
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      const path = (args as { filePath: string }).filePath;
      if (command !== 'read_file_as_base64') return undefined;
      if (path.startsWith('/gone/')) throw new Error('No such file');
      return srcOf(path);
    });
  });

  it.each([
    ['no result', []],
    ['one result', ['https://cdn/a.png']],
  ])('renders nothing for %s', (_label, items) => {
    const { container } = render(<OutputStrip results={results({ items })} kind="image" />);

    expect(container).toBeEmptyDOMElement();
  });

  describe('variants', () => {
    it('offers every result as the one to use, with the chosen one pressed', () => {
      render(
        <OutputStrip results={results({ activeIndex: 1 })} kind="image" onRegenerate={vi.fn()} />
      );

      const group = screen.getByRole('group', { name: 'Pick the result to use' });
      expect(group.querySelector('.output-strip-label')).toHaveTextContent(/^Use$/);

      const buttons = screen.getAllByRole('button');
      expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
        'Use result 1 for the next nodes',
        'Use result 2 for the next nodes',
        'Use result 3 for the next nodes',
      ]);
      expect(buttons.map((button) => button.getAttribute('aria-pressed'))).toEqual([
        'false',
        'true',
        'false',
      ]);
      expect(buttons[1]).toHaveClass('output-strip-item', 'active');
      expect(buttons[0]).not.toHaveClass('active');
    });

    it('clicking a result picks it by index', () => {
      const strip = results();
      render(<OutputStrip results={strip} kind="image" />);

      fireEvent.click(screen.getByRole('button', { name: 'Use result 3 for the next nodes' }));

      expect(strip.pick).toHaveBeenCalledTimes(1);
      expect(strip.pick).toHaveBeenCalledWith(2);
    });

    it('a click does not reach the node underneath', () => {
      const onNodeClick = vi.fn();
      render(
        <div onClick={onNodeClick}>
          <OutputStrip results={results()} kind="image" />
        </div>
      );

      fireEvent.click(screen.getByRole('button', { name: 'Use result 2 for the next nodes' }));

      expect(onNodeClick).not.toHaveBeenCalled();
    });
  });

  describe('a list', () => {
    it('regenerates only the previewed item unless a selection was made', () => {
      const regenerate = vi.fn();
      const strip = results({ isList: true, activeIndex: 1 });
      render(<OutputStrip results={strip} kind="video" onRegenerate={regenerate} />);

      fireEvent.click(screen.getByRole('button', { name: 'Regenerate #2' }));
      expect(regenerate).toHaveBeenCalledWith([1]);

      fireEvent.click(screen.getByRole('button', { name: 'Select' }));
      expect(screen.getByRole('button', { name: 'Regenerate (0)' })).toBeDisabled();
      const third = screen.getByRole('button', { name: 'Select item 3' });
      fireEvent.click(third);
      expect(third).toHaveAttribute('aria-pressed', 'true');
      fireEvent.click(screen.getByRole('button', { name: 'Select item 1' }));
      fireEvent.click(screen.getByRole('button', { name: 'Regenerate (2)' }));

      expect(regenerate).toHaveBeenLastCalledWith([0, 2]);
      expect(regenerate).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('button', { name: 'Select' })).toBeInTheDocument();
    });

    it('lets users deselect or cancel without running anything', () => {
      const regenerate = vi.fn();
      render(
        <OutputStrip results={results({ isList: true })} kind="text" onRegenerate={regenerate} />
      );

      fireEvent.click(screen.getByRole('button', { name: 'Select' }));
      const first = screen.getByRole('button', { name: 'Select item 1' });
      fireEvent.click(first);
      fireEvent.click(first);
      expect(first).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(regenerate).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Show item 1' })).toBeInTheDocument();
    });

    it('drops selections when a run replaces the list', () => {
      const regenerate = vi.fn();
      const { rerender } = render(
        <OutputStrip results={results({ isList: true })} kind="text" onRegenerate={regenerate} />
      );
      fireEvent.click(screen.getByRole('button', { name: 'Select' }));
      fireEvent.click(screen.getByRole('button', { name: 'Select item 3' }));
      rerender(
        <OutputStrip
          results={results({ isList: true, items: ['new', 'list'] })}
          kind="text"
          onRegenerate={regenerate}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: 'Regenerate #1' }));
      expect(regenerate).toHaveBeenCalledWith([0]);
    });

    it('shows which item is in view and lets the others be shown', () => {
      const strip = results({ isList: true, activeIndex: 1 });
      render(<OutputStrip results={strip} kind="image" />);

      const group = screen.getByRole('group', { name: 'Results of the list' });
      expect(group.querySelector('.output-strip-label')).toHaveTextContent(/^2 of 3$/);

      const buttons = screen.getAllByRole('button');
      expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
        'Show item 1',
        'Show item 2',
        'Show item 3',
      ]);
      expect(buttons.map((button) => button.getAttribute('title'))).toEqual([
        'Show item 1',
        'Show item 2',
        'Show item 3',
      ]);
      expect(screen.getByRole('button', { name: 'Show item 2' })).toHaveAttribute(
        'aria-pressed',
        'true'
      );

      fireEvent.click(screen.getByRole('button', { name: 'Show item 1' }));
      expect(strip.pick).toHaveBeenCalledWith(0);
    });
  });

  describe('what each button shows', () => {
    it('images that the webview can load are shown as thumbnails', () => {
      const items = ['https://cdn/a.png', 'data:image/png;base64,AAAA', 'blob:noder/1'];
      const { container } = render(<OutputStrip results={results({ items })} kind="image" />);

      const thumbnails = Array.from(container.querySelectorAll('img'));
      expect(thumbnails.map((img) => img.getAttribute('src'))).toEqual(items);
      // Decorative: the button carries the label.
      expect(thumbnails.map((img) => img.getAttribute('alt'))).toEqual(['', '', '']);
      expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
        '',
        '',
        '',
      ]);
    });

    it('images that are files on this machine are read and shown', async () => {
      const items = ['/Users/someone/noder/frame-1.png', 'https://cdn/b.png'];
      const { container } = render(<OutputStrip results={results({ items })} kind="image" />);

      await waitFor(() =>
        expect(
          Array.from(container.querySelectorAll('img')).map((img) => img.getAttribute('src'))
        ).toEqual([srcOf(items[0] as string), 'https://cdn/b.png'])
      );
      expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1);
    });

    it('videos are shown as a still from the start of each clip', async () => {
      const items = ['https://cdn/a.mp4', '/out/b.mp4'];
      const { container } = render(<OutputStrip results={results({ items })} kind="video" />);

      await waitFor(() =>
        expect(
          Array.from(container.querySelectorAll('video')).map((video) => video.getAttribute('src'))
        ).toEqual(['https://cdn/a.mp4', srcOf('/out/b.mp4')])
      );
      const frame = container.querySelector('video') as HTMLVideoElement;
      expect(frame).toHaveClass('video-frame');
      expect(frame.muted).toBe(true);
      expect(frame).toHaveAttribute('aria-hidden', 'true');
      expect(frame).not.toHaveAttribute('controls');
      expect(container.querySelectorAll('img')).toHaveLength(0);
    });

    it('shows the saved copy of a result rather than its URL', async () => {
      const items = ['https://replicate.delivery/a.mp4', 'https://replicate.delivery/b.mp4'];
      const sources = ['/Users/someone/Downloads/noder/a.mp4', items[1] as string];
      const { container } = render(
        <OutputStrip results={results({ items, sources })} kind="video" />
      );

      await waitFor(() =>
        expect(
          Array.from(container.querySelectorAll('video')).map((video) => video.getAttribute('src'))
        ).toEqual([srcOf(sources[0] as string), items[1]])
      );
    });

    it('falls back to the URL when the saved copy cannot be read', async () => {
      const items = ['https://cdn/a.png', 'https://cdn/b.png'];
      const sources = ['/gone/a.png', '/gone/b.png'];
      const { container } = render(
        <OutputStrip results={results({ items, sources })} kind="image" />
      );

      await waitFor(() =>
        expect(
          Array.from(container.querySelectorAll('img')).map((img) => img.getAttribute('src'))
        ).toEqual(items)
      );
    });

    it('numbers a file that cannot be read and has no URL to fall back to', async () => {
      const items = ['/gone/a.png', 'https://cdn/b.png'];
      render(<OutputStrip results={results({ items })} kind="image" />);

      await waitFor(() => expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1));
      const [missing] = screen.getAllByRole('button') as [HTMLElement];
      await waitFor(() => expect(missing).toHaveTextContent(/^1$/));
      expect(missing.querySelector('img')).toBeNull();
    });

    it.each(['audio', 'text'] as const)('%s results are numbered', (kind) => {
      const { container } = render(<OutputStrip results={results()} kind={kind} />);

      expect(container.querySelectorAll('img, video')).toHaveLength(0);
      expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
        '1',
        '2',
        '3',
      ]);
    });

    it('identical results still get one button each', () => {
      const items = ['https://cdn/same.png', 'https://cdn/same.png'];
      render(<OutputStrip results={results({ items })} kind="video" />);

      expect(screen.getAllByRole('button')).toHaveLength(2);
    });
  });
});
