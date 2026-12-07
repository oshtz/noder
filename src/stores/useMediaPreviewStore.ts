/**
 * Displayable sources for Media nodes that point at local files.
 *
 * A local file is read into a data URL so the webview can show it. That data
 * URL can be tens of megabytes, so it lives here, next to the graph, instead
 * of in node data (which is diffed for undo and serialized on every save).
 */

import { create } from 'zustand';

interface MediaPreviewState {
  /** nodeId -> a source the webview can display (data URL or http URL). */
  previews: Record<string, string>;
  setPreview: (nodeId: string, src: string | null) => void;
}

export const useMediaPreviewStore = create<MediaPreviewState>((set) => ({
  previews: {},
  setPreview: (nodeId, src) =>
    set((state) => {
      if ((state.previews[nodeId] ?? null) === src) return state;
      const previews = { ...state.previews };
      if (src) previews[nodeId] = src;
      else delete previews[nodeId];
      return { previews };
    }),
}));

export const getMediaPreview = (nodeId: string): string | null =>
  useMediaPreviewStore.getState().previews[nodeId] ?? null;
