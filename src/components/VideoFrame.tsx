/**
 * A still from the start of a video, for thumbnails. The video is muted and
 * never plays; it only seeks a little way in so the browser draws a frame.
 */

import React, { SyntheticEvent } from 'react';

interface VideoFrameProps {
  src: string;
  className?: string;
}

const showFirstFrame = (event: SyntheticEvent<HTMLVideoElement>): void => {
  const video = event.currentTarget;
  if (Number.isFinite(video.duration) && video.duration > 0) {
    video.currentTime = Math.min(0.1, video.duration / 2);
  }
};

export const VideoFrame: React.FC<VideoFrameProps> = ({ src, className }) => (
  <video
    src={src}
    className={`video-frame${className ? ` ${className}` : ''}`}
    muted
    playsInline
    preload="auto"
    tabIndex={-1}
    aria-hidden="true"
    onLoadedMetadata={showFirstFrame}
  />
);

export default VideoFrame;
