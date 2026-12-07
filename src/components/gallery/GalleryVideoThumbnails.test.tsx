import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { createRef } from 'react';
import { GalleryThumbnails } from './GalleryThumbnails';
import { GalleryGridView } from './GalleryGridView';
import type { Output } from './types';

const outputs: Output[] = [
  { id: '1', type: 'video', value: '/Users/someone/Downloads/noder/clip.mp4' },
  { id: '2', type: 'video', value: '/Users/someone/Downloads/noder/waiting.mp4' },
  { id: '3', type: 'image', value: 'https://cdn/still.png' },
  { id: '4', type: 'audio', value: '/Users/someone/Downloads/noder/song.mp3' },
];
// Only the first video has been read so far.
const convertedSrcs = { '1': 'data:video/mp4;base64,AAAA' };
const getDisplaySrc = (output: Output): string =>
  convertedSrcs[output.id as keyof typeof convertedSrcs] ?? output.value;

const shared = () => ({
  outputs,
  isDragging: false,
  onDragStart: vi.fn(),
  onDragEnd: vi.fn(),
  loadingImages: {},
  convertedSrcs,
  getDisplaySrc,
  convertLocalFile: vi.fn(),
  hasMore: false,
  isLoading: false,
  onLoadMore: vi.fn(),
  databaseInitialized: true,
});

describe('gallery video thumbnails', () => {
  it('the strip shows a still of each video once it is read, with a play badge', () => {
    const props = shared();
    const { container } = render(
      <GalleryThumbnails
        {...props}
        selectedIndex={0}
        onSelect={vi.fn()}
        thumbnailsRef={createRef<HTMLDivElement>()}
        onScrollLeft={vi.fn()}
        onScrollRight={vi.fn()}
      />
    );

    const [clip, waiting] = Array.from(container.querySelectorAll('.thumbnail')) as HTMLElement[];
    const frame = clip?.querySelector('video.video-frame');
    expect(frame).toHaveAttribute('src', 'data:video/mp4;base64,AAAA');
    expect(clip?.querySelector('.thumbnail-play')).not.toBeNull();
    // A video not read yet shows a placeholder and is asked for.
    expect(waiting?.querySelector('.thumbnail-skeleton')).not.toBeNull();
    expect(waiting?.querySelector('video')).toBeNull();
    expect(props.convertLocalFile).toHaveBeenCalledWith(outputs[1]?.value, '2');
    expect(container.querySelector('.thumbnail-audio')).not.toBeNull();
  });

  it('the grid shows a still of each video in its own shape', () => {
    const props = shared();
    const { container } = render(
      <GalleryGridView
        {...props}
        gridRef={createRef<HTMLDivElement>()}
        hoveredIndex={null}
        onHover={vi.fn()}
        onSelect={vi.fn()}
      />
    );

    const videos = container.querySelectorAll('.grid-video video.video-frame');
    expect(videos).toHaveLength(1);
    expect(videos[0]).toHaveAttribute('src', 'data:video/mp4;base64,AAAA');
    expect(container.querySelectorAll('.grid-skeleton')).toHaveLength(1);
    expect(props.convertLocalFile).toHaveBeenCalledWith(outputs[1]?.value, '2');
    expect(container.querySelector('img')).toHaveAttribute('src', 'https://cdn/still.png');
  });
});
