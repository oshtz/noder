/**
 * Where node settings are shown.
 *
 * The inspector panel owns a slot element; the node it is inspecting renders
 * its settings form into that slot (see NodeSettingsPopover).
 */

import { create } from 'zustand';

interface InspectorState {
  /** The node the inspector is currently showing, if it is open. */
  nodeId: string | null;
  /** DOM element inside the inspector that hosts the node's settings form. */
  slot: HTMLElement | null;
  setNodeId: (nodeId: string | null) => void;
  setSlot: (slot: HTMLElement | null) => void;
}

export const useInspectorStore = create<InspectorState>((set) => ({
  nodeId: null,
  slot: null,
  setNodeId: (nodeId) => set((state) => (state.nodeId === nodeId ? state : { nodeId })),
  setSlot: (slot) => set((state) => (state.slot === slot ? state : { slot })),
}));
