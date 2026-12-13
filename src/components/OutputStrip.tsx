/**
 * The row of results on a node that holds more than one: pick the variant to
 * use, or look through the items of a list.
 */

import React, { useEffect, useState } from 'react';
import { useMediaSrc } from '../hooks/useLocalMediaSrc';
import type { OutputItems } from '../hooks/useOutputItems';
import { VideoFrame } from './VideoFrame';

type StripKind = 'image' | 'video' | 'audio' | 'text';

interface OutputStripProps {
  results: OutputItems;
  onRegenerate?: (indices: number[]) => void;
  /** Images and videos are shown as thumbnails; everything else is numbered. */
  kind: StripKind;
}

const ItemPreview: React.FC<{ source: string; value: string; kind: StripKind; number: number }> = ({
  source,
  value,
  kind,
  number,
}) => {
  const { src } = useMediaSrc(source, value);
  if (src && kind === 'image') return <img src={src} alt="" draggable={false} />;
  if (src && kind === 'video') return <VideoFrame src={src} />;
  return <>{number}</>;
};

export const OutputStrip: React.FC<OutputStripProps> = ({ results, kind, onRegenerate }) => {
  const { items, sources, isList, activeIndex, pick } = results;
  const [selection, setSelection] = useState<number[] | null>(null);
  const canRegenerate = isList && !!onRegenerate;
  useEffect(() => setSelection(null), [items, canRegenerate]);

  if (items.length < 2) return null;
  const hasThumbnails = kind === 'image' || kind === 'video';

  return (
    <div
      className="output-strip nodrag nowheel"
      role="group"
      aria-label={isList ? 'Results of the list' : 'Pick the result to use'}
    >
      <div className={`output-strip-results${selection ? ' selecting' : ''}`}>
        <span className="output-strip-label">
          {isList ? `${activeIndex + 1} of ${items.length}` : 'Use'}
        </span>
        {items.map((item, index) => {
          const isActive = selection ? selection.includes(index) : index === activeIndex;
          const label = isList
            ? `${selection ? 'Select' : 'Show'} item ${index + 1}`
            : `Use result ${index + 1} for the next nodes`;
          return (
            <button
              key={`${index}-${item.slice(-24)}`}
              type="button"
              className={`output-strip-item${isActive ? ' active' : ''}`}
              aria-pressed={isActive}
              aria-label={label}
              title={label}
              onClick={(event) => {
                event.stopPropagation();
                pick(index);
                if (selection) {
                  setSelection(
                    isActive
                      ? selection.filter((i) => i !== index)
                      : [...selection, index].sort((a, b) => a - b)
                  );
                }
              }}
            >
              {hasThumbnails ? (
                <ItemPreview
                  source={sources[index] ?? item}
                  value={item}
                  kind={kind}
                  number={index + 1}
                />
              ) : (
                index + 1
              )}
            </button>
          );
        })}
      </div>
      {isList && onRegenerate && (
        <div className="output-strip-actions" onClick={(event) => event.stopPropagation()}>
          <button type="button" onClick={() => setSelection(selection ? null : [])}>
            {selection ? 'Cancel' : 'Select'}
          </button>
          <button
            type="button"
            disabled={selection?.length === 0}
            onClick={() => {
              onRegenerate(selection ?? [activeIndex]);
              setSelection(null);
            }}
          >
            {selection ? `Regenerate (${selection.length})` : `Regenerate #${activeIndex + 1}`}
          </button>
        </div>
      )}
    </div>
  );
};

export default OutputStrip;
