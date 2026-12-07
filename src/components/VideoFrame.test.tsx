import { describe, it, expect } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { VideoFrame } from './VideoFrame';

const loadWithDuration = (video: HTMLVideoElement, duration: number): void => {
  Object.defineProperty(video, 'duration', { configurable: true, value: duration });
  fireEvent(video, new Event('loadedmetadata'));
};

describe('VideoFrame', () => {
  it('is a silent, hidden-from-readers still that never plays', () => {
    const { container } = render(<VideoFrame src="blob:clip" className="extra" />);
    const video = container.querySelector('video') as HTMLVideoElement;

    expect(video).toHaveAttribute('src', 'blob:clip');
    expect(video).toHaveClass('video-frame', 'extra');
    expect(video.muted).toBe(true);
    expect(video).not.toHaveAttribute('autoplay');
    expect(video).not.toHaveAttribute('controls');
    expect(video).toHaveAttribute('aria-hidden', 'true');
    expect(video.tabIndex).toBe(-1);
  });

  it.each([
    [5, 0.1],
    [0.1, 0.05],
  ])('seeks a little way into a %ss clip so a frame is drawn (to %ss)', (duration, expected) => {
    const { container } = render(<VideoFrame src="blob:clip" />);
    const video = container.querySelector('video') as HTMLVideoElement;

    loadWithDuration(video, duration);

    expect(video.currentTime).toBeCloseTo(expected);
  });

  it.each([NaN, Infinity, 0])('leaves a clip of unknown length (%s) where it is', (duration) => {
    const { container } = render(<VideoFrame src="blob:clip" />);
    const video = container.querySelector('video') as HTMLVideoElement;

    loadWithDuration(video, duration);

    expect(video.currentTime).toBe(0);
  });
});
