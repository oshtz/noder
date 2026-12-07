/**
 * Node data updates
 *
 * Node components never mutate their `data` prop. Every change to a node's
 * data goes through `updateNodeData`, which the app applies to the single
 * `nodes` state (see `useNodeDataUpdates`). That keeps the canvas, workflow
 * runs, saving, dirty tracking and undo/redo looking at the same values.
 */

import { emit } from './eventBus';

export const NODE_DATA_UPDATED_EVENT = 'nodeDataUpdated';

export type NodeDataUpdates = Record<string, unknown>;

export interface NodeDataUpdateOptions {
  /**
   * Record an undo step before applying the change. Use for edits the user
   * made directly (typing a prompt, changing a setting); leave off for
   * derived or runtime values (outputs, upload state, connected inputs).
   */
  history?: boolean;
}

export interface NodeDataUpdatedDetail {
  nodeId: string;
  updates: NodeDataUpdates;
  history?: boolean;
}

/**
 * Merge `updates` into the data of node `nodeId`.
 */
export function updateNodeData(
  nodeId: string,
  updates: NodeDataUpdates,
  options: NodeDataUpdateOptions = {}
): void {
  if (!nodeId || !updates || Object.keys(updates).length === 0) return;
  emit<NodeDataUpdatedDetail>(NODE_DATA_UPDATED_EVENT, {
    nodeId,
    updates,
    history: options.history === true,
  });
}

/**
 * True when every key in `updates` already has the same value in `data`.
 */
export function isNoopDataUpdate(
  data: Record<string, unknown> | undefined,
  updates: NodeDataUpdates
): boolean {
  if (!data) return false;
  return Object.keys(updates).every((key) => Object.is(data[key], updates[key]));
}

/**
 * Short model label shown in a node's header badge.
 */
export function modelBadge(model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  return model.split('/').pop() || model;
}
