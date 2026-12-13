/**
 * What is connected to a node (chips, images), read from the graph itself.
 */

import { useCallback, useMemo } from 'react';
import { useStore, type ReactFlowState } from '@xyflow/react';
import { getEffectiveChipId, replaceChipPlaceholders } from '../utils/chips';
import { useMediaPreviewStore } from '../stores/useMediaPreviewStore';

const sameRecord = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => a[key] === b[key]);
};

/** Map of chipId -> content for every chip node wired into `nodeId`. */
export function useConnectedChips(nodeId: string): Record<string, string> {
  const selector = useCallback(
    (state: ReactFlowState): Record<string, string> => {
      const chips: Record<string, string> = {};
      state.edges.forEach((edge) => {
        if (edge.target !== nodeId) return;
        const source = state.nodeLookup.get(edge.source);
        if (!source || source.type !== 'chip') return;
        const chipId = getEffectiveChipId(source.id, source.data?.chipId);
        chips[chipId] = typeof source.data?.content === 'string' ? source.data.content : '';
      });
      return chips;
    },
    [nodeId]
  );

  return useStore(selector, sameRecord);
}

/** A prompt with its chip placeholders filled in, for previews. */
export function useChipPreview(
  nodeId: string,
  prompt: string | undefined
): { chipValues: Record<string, string>; hasChipsConnected: boolean; promptWithChips: string } {
  const chipValues = useConnectedChips(nodeId);
  const promptWithChips = useMemo(
    () => replaceChipPlaceholders(prompt || '', chipValues),
    [prompt, chipValues]
  );
  return {
    chipValues,
    hasChipsConnected: Object.keys(chipValues).length > 0,
    promptWithChips,
  };
}

export interface ConnectedImage {
  sourceId: string;
  title: string;
  url: string | null;
}

const sameImages = (a: ConnectedImage[], b: ConnectedImage[]): boolean =>
  a.length === b.length &&
  a.every(
    (item, index) =>
      item.sourceId === b[index].sourceId &&
      item.title === b[index].title &&
      item.url === b[index].url
  );

const asUrl = (value: unknown): string | null =>
  typeof value === 'string' && value ? value : null;

/** The image each node wired into `nodeId`'s input currently holds. */
export function useConnectedImages(nodeId: string, handleId = 'in'): ConnectedImage[] {
  const previews = useMediaPreviewStore((state) => state.previews);
  const selector = useCallback(
    (state: ReactFlowState): ConnectedImage[] => {
      const images: ConnectedImage[] = [];
      state.edges.forEach((edge) => {
        if (edge.target !== nodeId) return;
        if (edge.targetHandle && edge.targetHandle !== handleId) return;
        const source = state.nodeLookup.get(edge.source);
        if (!source) return;
        const data = (source.data || {}) as Record<string, unknown>;
        const isImageSource =
          source.type === 'image' ||
          source.type === 'comfyui' ||
          source.type === 'upscaler' ||
          (source.type === 'media' && (data.mediaType ?? 'image') === 'image');
        if (!isImageSource) return;
        const mediaPath = asUrl(data.mediaPath);
        images.push({
          sourceId: source.id,
          title: asUrl(data.customTitle) || asUrl(data.title) || source.type || source.id,
          url:
            previews[source.id] ||
            (source.type !== 'comfyui' && asUrl(data.output)) ||
            (mediaPath && /^(data:|https?:\/\/)/.test(mediaPath) ? mediaPath : null) ||
            asUrl(data.imageUrl),
        });
      });
      return images;
    },
    [nodeId, handleId, previews]
  );

  return useStore(selector, sameImages);
}

/** True when something is wired into `nodeId` (on `handleId`, when given). */
export function useHasIncomingConnection(nodeId: string, handleId?: string): boolean {
  const selector = useCallback(
    (state: ReactFlowState): boolean =>
      state.edges.some(
        (edge) => edge.target === nodeId && (!handleId || edge.targetHandle === handleId)
      ),
    [nodeId, handleId]
  );
  return useStore(selector);
}
