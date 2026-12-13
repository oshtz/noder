import { useCallback } from 'react';
import type { Node } from '@xyflow/react';

export interface ErrorRecoveryHandlersConfig {
  setNodes: React.Dispatch<React.SetStateAction<Node[]>>;
  removeFailedNode: (nodeId: string) => void;
  clearFailedNodes: () => void;
  runWorkflow: (options?: {
    trigger?: string;
    resume?: boolean;
    retryNodeIds?: string[];
    retryFailed?: boolean;
    skipFailed?: boolean;
    continueOnError?: boolean;
    onStart?: () => void;
  }) => void;
}

export interface ErrorRecoveryHandlersResult {
  handleRetryNode: (nodeId: string) => void;
  handleRetryAll: () => void;
  handleSkipErrors: () => void;
}

export function useErrorRecoveryHandlers({
  setNodes,
  removeFailedNode,
  clearFailedNodes,
  runWorkflow,
}: ErrorRecoveryHandlersConfig): ErrorRecoveryHandlersResult {
  const handleRetryNode = useCallback(
    (nodeId: string): void => {
      runWorkflow({
        trigger: 'retry-node',
        resume: true,
        retryNodeIds: [nodeId],
        onStart: () => {
          removeFailedNode(nodeId);
          setNodes((nds) =>
            nds.map((n) => ({
              ...n,
              className: n.id === nodeId ? (n.className || '').replace(' error', '') : n.className,
              data: n.id === nodeId ? { ...n.data, error: null } : n.data,
            }))
          );
        },
      });
    },
    [removeFailedNode, runWorkflow, setNodes]
  );

  const clearAllErrors = useCallback((): void => {
    clearFailedNodes();
    setNodes((nds) =>
      nds.map((n) => ({
        ...n,
        className: (n.className || '').replace(' error', ''),
        data: { ...n.data, error: null },
      }))
    );
  }, [clearFailedNodes, setNodes]);

  const handleRetryAll = useCallback((): void => {
    runWorkflow({ trigger: 'retry-all', resume: true, retryFailed: true, onStart: clearAllErrors });
  }, [clearAllErrors, runWorkflow]);

  const handleSkipErrors = useCallback((): void => {
    runWorkflow({
      trigger: 'skip-errors',
      resume: true,
      skipFailed: true,
      continueOnError: true,
      onStart: clearAllErrors,
    });
  }, [clearAllErrors, runWorkflow]);

  return {
    handleRetryNode,
    handleRetryAll,
    handleSkipErrors,
  };
}
