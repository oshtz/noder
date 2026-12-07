import React, { useState, useEffect, useCallback } from 'react';
import { FaImage } from 'react-icons/fa';
import { useConnectedImages } from '../hooks/useConnectedChips';
import './ImagePreviewStrip.css';

interface ImagePreviewStripProps {
  nodeId: string;
}

/**
 * Thumbnails of the images connected to a node's input.
 */
export const ImagePreviewStrip: React.FC<ImagePreviewStripProps> = ({ nodeId }) => {
  const images = useConnectedImages(nodeId);
  const [failedUrls, setFailedUrls] = useState<Set<string>>(new Set());

  const urls = images.map((image) => image.url).filter((url): url is string => !!url);
  const urlsKey = urls.map((url) => `${url.length}:${url.slice(0, 64)}`).join('|');

  // A changed set of images gets a fresh chance to load.
  useEffect(() => {
    setFailedUrls(new Set());
  }, [urlsKey]);

  const handleImageError = useCallback((url: string): void => {
    setFailedUrls((prev) => new Set([...prev, url]));
  }, []);

  if (urls.length === 0) {
    return null;
  }

  return (
    <div className="image-preview-strip" role="list" aria-label="Connected image previews">
      {urls.map((url, index) => (
        <div
          key={`${index}-${url.length}-${url.slice(0, 50)}`}
          className="image-preview-item"
          role="listitem"
        >
          {!failedUrls.has(url) ? (
            <img
              src={url}
              alt={`Connected image ${index + 1}`}
              className="image-preview-thumbnail"
              onError={() => handleImageError(url)}
              loading="lazy"
              draggable={false}
            />
          ) : (
            <div
              style={{
                width: '100%',
                height: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#888',
                userSelect: 'none',
              }}
              role="img"
              aria-label="Failed to load image"
            >
              <FaImage size={20} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
};

export default ImagePreviewStrip;
