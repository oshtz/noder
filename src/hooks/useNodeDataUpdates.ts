/**
 * Applies node data updates (see utils/nodeData.ts) to the app's node state.
 */

import { useEffect, useRef } from 'react';
import type { Node } from '@xyflow/react';
import { on } from '../utils/eventBus';
import {
  NODE_DATA_UPDATED_EVENT,
  isNoopDataUpdate,
  type NodeDataUpdatedDetail,
} from '../utils/nodeData';

/** Edits to the same node closer together than this share one undo step. */
const EDIT_BURST_MS = 1000;

export interface UseNodeDataUpdatesOptions {
  setNodes: React.Dispatch<React.SetStateAction<Node[]>>;
  takeSnapshotRef: React.MutableRefObject<((force?: boolean) => void) | null>;
}

export function useNodeDataUpdates({ setNodes, takeSnapshotRef }: UseNodeDataUpdatesOptions): void {
  const lastEditRef = useRef<{ nodeId: string; at: number } | null>(null);

  useEffect(() => {
    const handleNodeDataUpdated = (event: CustomEvent<NodeDataUpdatedDetail>): void => {
      const { nodeId, updates, history } = event.detail || ({} as NodeDataUpdatedDetail);
      if (!nodeId || !updates) return;

      if (history) {
        const now = Date.now();
        const last = lastEditRef.current;
        const sameBurst = last && last.nodeId === nodeId && now - last.at < EDIT_BURST_MS;
        // Snapshot the state from before the first edit of a burst, so one
        // undo restores what the user had before they started typing.
        if (!sameBurst) takeSnapshotRef.current?.(true);
        lastEditRef.current = { nodeId, at: now };
      }

      setNodes((nds) => {
        let changed = false;
        const next = nds.map((node) => {
          if (node.id !== nodeId) return node;
          if (isNoopDataUpdate(node.data, updates)) return node;
          changed = true;
          return { ...node, data: { ...node.data, ...updates } };
        });
        return changed ? next : nds;
      });
    };

    return on<NodeDataUpdatedDetail>(NODE_DATA_UPDATED_EVENT, handleNodeDataUpdated);
  }, [setNodes, takeSnapshotRef]);
}
