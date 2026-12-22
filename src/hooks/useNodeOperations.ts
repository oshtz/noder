import { useCallback } from 'react';
import type { Node, Edge, NodeChange, EdgeChange } from '@xyflow/react';
import { applyNodeChanges, applyEdgeChanges } from '@xyflow/react';
import { emit } from '../utils/eventBus';
import { deleteFileFromReplicate } from '../utils/replicateFiles';
import { markEdgeGlows } from '../utils/workflowHelpers';
import { getHelperLines } from '../components/HelperLines';
import { nodeCreators } from '../nodes';
import { useSettingsStore, type NodeType as ModelNodeType } from '../stores/useSettingsStore';
import { getProviderAvailability } from '../engine/providers/availability';

import { logger } from '../utils/logger';
export interface NodeOperationsConfig {
  nodes: Node[];
  edges: Edge[];
  setNodes: React.Dispatch<React.SetStateAction<Node[]>>;
  setEdges: React.Dispatch<React.SetStateAction<Edge[]>>;
  selectedNodeId: string | null;
  setSelectedNodeId: React.Dispatch<React.SetStateAction<string | null>>;
  setHelperLines: React.Dispatch<
    React.SetStateAction<{ horizontal: number | null; vertical: number | null }>
  >;
  takeSnapshotRef: React.MutableRefObject<((force?: boolean) => void) | null>;
  showWelcome: boolean;
  setShowWelcome: React.Dispatch<React.SetStateAction<boolean>>;
  setWelcomePinned: React.Dispatch<React.SetStateAction<boolean>>;
  defaultTextModel?: string;
  defaultImageModel?: string;
  defaultVideoModel?: string;
  defaultAudioModel?: string;
  defaultUpscalerModel?: string;
}

export interface NodeOperationsResult {
  handleRemoveNode: (nodeId: string) => Promise<void>;
  handleAddNode: (type: string, position?: { x: number; y: number }) => string | null;
  moveNodeOrder: (nodeId: string, direction: 'up' | 'down') => void;
  handleNodesChange: (changes: NodeChange[]) => void;
  handleEdgesChange: (changes: EdgeChange[]) => void;
  handleNodeDragStart: () => void;
  handleNodeDrag: (event: MouseEvent | TouchEvent, node: Node) => void;
  handleNodeDragStop: () => void;
}

export function useNodeOperations({
  nodes,
  edges,
  setNodes,
  setEdges,
  selectedNodeId,
  setSelectedNodeId,
  setHelperLines,
  takeSnapshotRef,
  showWelcome,
  setShowWelcome,
  setWelcomePinned,
  defaultTextModel,
  defaultImageModel,
  defaultVideoModel,
  defaultAudioModel,
  defaultUpscalerModel,
}: NodeOperationsConfig): NodeOperationsResult {
  // Node removal handler
  const handleRemoveNode = useCallback(
    async (nodeId: string): Promise<void> => {
      takeSnapshotRef.current?.(true);
      const nodeToRemove = nodes.find((n) => n.id === nodeId);

      if (nodeToRemove?.type === 'media' && typeof nodeToRemove.data.replicateFileId === 'string') {
        try {
          await deleteFileFromReplicate(nodeToRemove.data.replicateFileId);
        } catch (error) {
          logger.warn(`Failed to cleanup file for node ${nodeId}:`, error);
        }
      }

      setNodes((nds) => {
        const removingNode = nds.find((n) => n.id === nodeId);
        const isGroupNode = removingNode?.type === 'group';

        return nds
          .filter((node) => node.id !== nodeId)
          .map((node) => {
            if (isGroupNode && (node.parentId === nodeId || node.parentId === nodeId)) {
              const {
                parentId: _parentNode,
                parentId: _parentId,
                extent: _extent,
                ...cleanNode
              } = node;
              return {
                ...cleanNode,
                position: {
                  x: node.position.x + (removingNode?.position?.x || 0),
                  y: node.position.y + (removingNode?.position?.y || 0) - 40,
                },
              } as Node;
            }
            return node;
          });
      });

      setEdges((eds) =>
        markEdgeGlows(eds.filter((edge) => edge.source !== nodeId && edge.target !== nodeId))
      );
      emit('deleteElements', { nodeId });
    },
    [nodes, setNodes, setEdges, takeSnapshotRef]
  );

  // Node addition handler
  const handleAddNode = useCallback(
    (type: string, position: { x: number; y: number } = { x: 100, y: 100 }): string | null => {
      if (showWelcome) {
        setShowWelcome(false);
        setWelcomePinned(false);
      }

      const nodeId = `${type}-${Date.now()}`;
      const createNodeFn = nodeCreators[type];
      if (!createNodeFn) {
        logger.error(`No creator function found for node type: ${type}`);
        return null;
      }

      const highestOrder = nodes.reduce(
        (max, node) => Math.max(max, Number(node.data.executionOrder) || 0),
        0
      );

      const defaultModelMap: Record<string, string | undefined> = {
        text: defaultTextModel,
        image: defaultImageModel,
        video: defaultVideoModel,
        audio: defaultAudioModel,
        upscaler: defaultUpscalerModel,
      };

      // The default provider from Settings applies to its default model, and
      // only when that provider is set up. Otherwise the provider is worked
      // out from the model when the node runs.
      const defaultModel = defaultModelMap[type];
      const settings = useSettingsStore.getState();
      const preferredProvider =
        defaultModel && type in defaultModelMap
          ? settings.getDefaultProvider(type as ModelNodeType)
          : null;
      const defaultProvider =
        preferredProvider && getProviderAvailability()[preferredProvider]
          ? preferredProvider
          : undefined;

      const newNode = createNodeFn({
        id: nodeId,
        handleRemoveNode: handleRemoveNode,
        position: position,
        defaultModel,
        defaultProvider,
        data: {
          executionOrder: highestOrder + 1,
        },
      });

      takeSnapshotRef.current?.(true);
      setNodes((nds) => nds.concat(newNode as Node));
      return nodeId;
    },
    [
      handleRemoveNode,
      nodes,
      setNodes,
      takeSnapshotRef,
      showWelcome,
      setShowWelcome,
      setWelcomePinned,
      defaultTextModel,
      defaultImageModel,
      defaultVideoModel,
      defaultAudioModel,
      defaultUpscalerModel,
    ]
  );

  // Move node order handler
  const moveNodeOrder = useCallback(
    (nodeId: string, direction: 'up' | 'down'): void => {
      takeSnapshotRef.current?.(true);
      setNodes((nds) => {
        const sortedNodes = [...nds].sort(
          (a, b) => (Number(a.data.executionOrder) || 0) - (Number(b.data.executionOrder) || 0)
        );
        const nodeIndex = sortedNodes.findIndex((n) => n.id === nodeId);
        if (nodeIndex === -1) return nds;

        let newIndex = nodeIndex;
        if (direction === 'up' && nodeIndex > 0) newIndex = nodeIndex - 1;
        else if (direction === 'down' && nodeIndex < sortedNodes.length - 1) {
          newIndex = nodeIndex + 1;
        }

        if (newIndex !== nodeIndex) {
          const nodeA = sortedNodes[nodeIndex];
          const nodeB = sortedNodes[newIndex];
          if (nodeA && nodeB) {
            sortedNodes[nodeIndex] = nodeB;
            sortedNodes[newIndex] = nodeA;
          }
        }

        return sortedNodes.map((node, idx) => ({
          ...node,
          data: { ...node.data, executionOrder: idx + 1 },
        }));
      });
    },
    [setNodes, takeSnapshotRef]
  );

  // Handle nodes change
  const handleNodesChange = useCallback(
    (changes: NodeChange[]): void => {
      // React Flow also reports the removal of nodes the app has already
      // removed itself. Recording those would add an undo step that does nothing.
      const hasStructuralChange = changes.some(
        (c) => c.type === 'add' || (c.type === 'remove' && nodes.some((n) => n.id === c.id))
      );

      setNodes((nds) => {
        let updatedNodes = applyNodeChanges(changes, nds as Node[]) as Node[];

        const removedGroupIds = changes
          .filter((c) => c.type === 'remove')
          .map((c) => c.id)
          .filter((id) => nds.find((n) => n.id === id)?.type === 'group');

        if (removedGroupIds.length > 0) {
          updatedNodes = updatedNodes.map((node) => {
            const parentId = node.parentId || node.parentId;
            if (parentId && removedGroupIds.includes(parentId)) {
              const removedGroup = nds.find((n) => n.id === parentId);
              const {
                parentId: _parentNode2,
                parentId: _pId,
                extent: _extent2,
                ...cleanNode
              } = node;
              return {
                ...cleanNode,
                position: {
                  x: node.position.x + (removedGroup?.position?.x || 0),
                  y: node.position.y + (removedGroup?.position?.y || 0) - 40,
                },
              } as Node;
            }
            return node;
          });
        }

        return updatedNodes;
      });

      // One batch can both select a node and deselect the previous one, in
      // either order; the newly selected node wins.
      let newlySelectedId: string | null = null;
      let deselectedCurrent = false;
      changes.forEach((change) => {
        if (change.type !== 'select') return;
        if (change.selected) newlySelectedId = change.id;
        else if (change.id === selectedNodeId) deselectedCurrent = true;
      });
      if (newlySelectedId) setSelectedNodeId(newlySelectedId);
      else if (deselectedCurrent) setSelectedNodeId(null);

      if (hasStructuralChange) takeSnapshotRef.current?.(true);
    },
    [nodes, selectedNodeId, setSelectedNodeId, setNodes, takeSnapshotRef]
  );

  // Handle edges change
  const handleEdgesChange = useCallback(
    (changes: EdgeChange[]): void => {
      const hasRemovals = changes.some((c) => c.type === 'remove');
      const hasAdditions = changes.some((c) => c.type === 'add');

      changes.forEach((change) => {
        if (change.type === 'remove') emit('deleteEdge', { edgeId: change.id });
      });

      const removesShownEdge = changes.some(
        (c) => c.type === 'remove' && edges.some((edge) => edge.id === c.id)
      );
      if (removesShownEdge || hasAdditions) takeSnapshotRef.current?.(true);

      setEdges((eds) => {
        const updatedEdges = applyEdgeChanges(changes, eds as Edge[]) as Edge[];
        return hasRemovals ? markEdgeGlows(updatedEdges) : updatedEdges;
      });

      emit('edgesChange', { changes });
      if (hasRemovals) emit('deleteElements', { changes });
    },
    [edges, setEdges, takeSnapshotRef]
  );

  // Node drag handlers
  const handleNodeDragStart = useCallback(() => takeSnapshotRef.current?.(true), [takeSnapshotRef]);

  const handleNodeDrag = useCallback(
    (event: MouseEvent | TouchEvent, node: Node): void => {
      const { horizontal, vertical, snapPosition } = getHelperLines(node, nodes as Node[]);
      setHelperLines({ horizontal, vertical });
      if (snapPosition) {
        setNodes((nds) =>
          nds.map((n) => (n.id === node.id ? { ...n, position: snapPosition } : n))
        );
      }
    },
    [nodes, setNodes, setHelperLines]
  );

  const handleNodeDragStop = useCallback(() => {
    setHelperLines({ horizontal: null, vertical: null });
  }, [setHelperLines]);

  return {
    handleRemoveNode,
    handleAddNode,
    moveNodeOrder,
    handleNodesChange,
    handleEdgesChange,
    handleNodeDragStart,
    handleNodeDrag,
    handleNodeDragStop,
  };
}
