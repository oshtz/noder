/**
 * Running a node from inside the node (Tab in the prompt, Generate button).
 *
 * A node does not call providers itself. It asks the app to run it, and the
 * app runs it through the same workflow runner as the Run button. Status,
 * error and output come back through the node's data.
 */

import { useCallback } from 'react';
import { emit } from '../utils/eventBus';

export const RUN_NODE_EVENT = 'runNode';

export interface RunNodeDetail {
  nodeId: string;
}

export function requestNodeRun(nodeId: string): void {
  emit<RunNodeDetail>(RUN_NODE_EVENT, { nodeId });
}

export interface UseNodeRunResult {
  isProcessing: boolean;
  error: string | null;
  handleGenerate: () => void;
}

export function useNodeRun(
  nodeId: string,
  data: { isProcessing?: unknown; error?: unknown }
): UseNodeRunResult {
  const handleGenerate = useCallback((): void => requestNodeRun(nodeId), [nodeId]);

  return {
    isProcessing: data.isProcessing === true,
    error: typeof data.error === 'string' && data.error ? data.error : null,
    handleGenerate,
  };
}
