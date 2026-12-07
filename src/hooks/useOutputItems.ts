/**
 * The results a node holds, and which one is in view.
 *
 * A node can hold several results for two reasons:
 * - variants: one request returned several (e.g. four images). The one the
 *   user picks is what flows to the next node.
 * - a list: the node ran once per item. Every item flows on; picking one only
 *   changes which is shown.
 *
 * Provider URLs expire (Replicate's after about an hour), so each result is
 * shown from the copy the app saved for the gallery when there is one.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getStoredValues } from '../engine/cache';
import { getSelectedIndex } from '../engine/values';
import { updateNodeData } from '../utils/nodeData';
import { findLocalCopies } from '../utils/database';
import { logger } from '../utils/logger';

export interface OutputItems {
  items: string[];
  /** What to display for each item: its saved copy when known, else the item. */
  sources: string[];
  isList: boolean;
  activeIndex: number;
  activeValue: string | null;
  activeSource: string | null;
  pick: (index: number) => void;
}

const isRemoteUrl = (value: string): boolean => /^https?:\/\//i.test(value);

/** The saved copies a node knows of, by the URL they were downloaded from. */
export function getOutputFiles(data: Record<string, unknown>): Record<string, string> {
  const files = data.outputFiles;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return {};
  return Object.fromEntries(
    Object.entries(files as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''
    )
  );
}

export function useOutputItems(nodeId: string, data: Record<string, unknown>): OutputItems {
  const { output, outputs, outputIsList, selectedOutputIndex, outputFiles } = data;
  const items = useMemo(() => getStoredValues({ output, outputs }), [output, outputs]);
  const files = useMemo(() => getOutputFiles({ outputFiles }), [outputFiles]);
  const isList = outputIsList === true;
  const [viewIndex, setViewIndex] = useState(0);
  // The copies known when a lookup returns, which may be newer than when it started.
  const filesRef = useRef(files);
  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  // Results made before nodes remembered their copies: ask the gallery.
  const unknown = useMemo(
    () => items.filter((item) => isRemoteUrl(item) && !files[item]),
    [items, files]
  );
  const unknownKey = unknown.join('\n');
  useEffect(() => {
    if (!unknownKey) return undefined;
    let cancelled = false;
    findLocalCopies(unknownKey.split('\n'))
      .then((found) => {
        if (cancelled || Object.keys(found).length === 0) return;
        updateNodeData(nodeId, { outputFiles: { ...filesRef.current, ...found } });
      })
      .catch((error) => logger.warn('[Outputs] Could not look up saved copies:', error));
    return () => {
      cancelled = true;
    };
  }, [nodeId, unknownKey]);

  const sources = useMemo(() => items.map((item) => files[item] ?? item), [items, files]);

  const activeIndex = isList
    ? Math.min(viewIndex, Math.max(items.length - 1, 0))
    : getSelectedIndex({ selectedOutputIndex }, items.length);

  const pick = useCallback(
    (index: number): void => {
      if (index < 0 || index >= items.length) return;
      if (isList) {
        setViewIndex(index);
        return;
      }
      updateNodeData(
        nodeId,
        { selectedOutputIndex: index, output: items[index] },
        { history: true }
      );
    },
    [nodeId, isList, items]
  );

  return {
    items,
    sources,
    isList,
    activeIndex,
    activeValue: items[activeIndex] ?? null,
    activeSource: sources[activeIndex] ?? null,
    pick,
  };
}
