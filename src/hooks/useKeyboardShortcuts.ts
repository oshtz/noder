import { useCallback, useEffect, useRef } from 'react';
import { Node, Edge, ReactFlowInstance } from '@xyflow/react';
import { sortNodesForReactFlow } from '../utils/createNode';

import { logger } from '../utils/logger';
// ============================================================================
// Types
// ============================================================================

interface ClipboardContent {
  nodes: Node[];
  edges: Edge[];
}

export interface UseKeyboardShortcutsOptions {
  nodes: Node[];
  edges: Edge[];
  setNodes: (nodes: Node[] | ((nodes: Node[]) => Node[])) => void;
  setEdges: (edges: Edge[] | ((edges: Edge[]) => Edge[])) => void;
  handleRemoveNode: (nodeId: string) => void;
  reactFlowInstance?: ReactFlowInstance | null;
  onGroupSelection?: () => void;
  onUngroupSelection?: (groupId: string) => void;
  onRunWorkflow?: () => void;
  isProcessing?: boolean;
  onShowShortcuts?: () => void;
}

export interface UseKeyboardShortcutsReturn {
  deleteSelectedNodes: () => void;
  duplicateSelectedNodes: () => void;
  copySelectedNodes: () => void;
  pasteNodes: () => void;
  groupSelectedNodes?: () => void;
  ungroupSelectedNodes?: (groupId: string) => void;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Copies of nodes, with the edges among them. A copy inside a copied group
 * belongs to the new group and keeps its place in it; everything else moves by
 * `offset`.
 */
function cloneGraph(
  sources: Node[],
  sourceEdges: Edge[],
  offset: number,
  orderOffset: number
): { nodes: Node[]; edges: Edge[] } {
  const newIds = new Map(
    sources.map((node) => [
      node.id,
      `${node.type}-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
    ])
  );

  const nodes = sources.map((node): Node => {
    const parentId = node.parentId && newIds.get(node.parentId);
    // Requests still running belong to the original.
    const { pendingBatch: _batch, pendingJobs: _jobs, ...data } = node.data;
    return {
      ...node,
      id: newIds.get(node.id) as string,
      ...(parentId ? { parentId } : {}),
      position: parentId
        ? node.position
        : { x: node.position.x + offset, y: node.position.y + offset },
      selected: true,
      data: {
        ...data,
        executionOrder: ((node.data?.executionOrder as number) || 0) + orderOffset,
      },
    };
  });

  const edges = sourceEdges.flatMap((edge): Edge[] => {
    const source = newIds.get(edge.source);
    const target = newIds.get(edge.target);
    if (!source || !target) return [];
    const id = `e${source}-${edge.sourceHandle}-${target}-${edge.targetHandle}`;
    return [{ ...edge, id, source, target }];
  });

  return { nodes, edges };
}

// ============================================================================
// Hook Implementation
// ============================================================================

/**
 * Hook for handling keyboard shortcuts in the workflow editor
 *
 * Shortcuts:
 * - Delete/Backspace: Delete selected nodes
 * - Ctrl+D: Duplicate selected nodes
 * - Ctrl+C: Copy selected nodes
 * - Ctrl+V: Paste copied nodes
 * - Ctrl+G: Group selected nodes
 * - Ctrl+Shift+G: Ungroup selected group
 * - Ctrl+Enter: Run workflow
 * - ?: Show keyboard shortcuts overlay
 */
export const useKeyboardShortcuts = ({
  nodes,
  edges,
  setNodes,
  setEdges,
  handleRemoveNode,
  reactFlowInstance: _reactFlowInstance,
  onGroupSelection,
  onUngroupSelection,
  onRunWorkflow,
  isProcessing,
  onShowShortcuts,
}: UseKeyboardShortcutsOptions): UseKeyboardShortcutsReturn => {
  const clipboardRef = useRef<ClipboardContent>({ nodes: [], edges: [] });

  // Get selected nodes
  const getSelectedNodes = useCallback((): Node[] => {
    return nodes.filter((node) => node.selected);
  }, [nodes]);

  // Delete selected nodes
  const deleteSelectedNodes = useCallback((): void => {
    const selectedNodes = getSelectedNodes();
    if (selectedNodes.length === 0) return;

    selectedNodes.forEach((node) => {
      handleRemoveNode(node.id);
    });
  }, [getSelectedNodes, handleRemoveNode]);

  /** The selected nodes, with everything inside a selected group. */
  const getNodesToCopy = useCallback((): Node[] => {
    const ids = new Set(getSelectedNodes().map((node) => node.id));
    return nodes.filter((node) => ids.has(node.id) || (node.parentId && ids.has(node.parentId)));
  }, [getSelectedNodes, nodes]);

  /** Put copies on the canvas and select them instead of the originals. */
  const addCopies = useCallback(
    (sources: Node[], sourceEdges: Edge[], offset: number, orderOffset: number): void => {
      const copies = cloneGraph(sources, sourceEdges, offset, orderOffset);
      // Sort to ensure parent/group nodes come before children
      setNodes((nds) =>
        sortNodesForReactFlow([...nds.map((n) => ({ ...n, selected: false })), ...copies.nodes])
      );
      if (copies.edges.length > 0) setEdges((eds) => [...eds, ...copies.edges]);
    },
    [setNodes, setEdges]
  );

  // Duplicate selected nodes
  const duplicateSelectedNodes = useCallback((): void => {
    const sources = getNodesToCopy();
    if (sources.length === 0) return;
    addCopies(sources, edges, 50, sources.length);
  }, [getNodesToCopy, edges, addCopies]);

  // Copy selected nodes to clipboard
  const copySelectedNodes = useCallback((): void => {
    const sources = getNodesToCopy();
    if (sources.length === 0) return;
    const ids = new Set(sources.map((node) => node.id));
    const copiedEdges = edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target));
    clipboardRef.current = { nodes: sources, edges: copiedEdges };
    logger.debug('[Shortcuts] Copied', sources.length, 'nodes and', copiedEdges.length, 'edges');
  }, [getNodesToCopy, edges]);

  // Paste nodes from clipboard
  const pasteNodes = useCallback((): void => {
    const clipboard = clipboardRef.current;
    if (clipboard.nodes.length === 0) return;
    addCopies(clipboard.nodes, clipboard.edges, 100, nodes.length);
    logger.debug(
      '[Shortcuts] Pasted',
      clipboard.nodes.length,
      'nodes and',
      clipboard.edges.length,
      'edges'
    );
  }, [nodes.length, addCopies]);

  // Handle keyboard events
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      // Don't trigger shortcuts when typing in inputs/textareas
      const target = event.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) {
        return;
      }

      // Delete/Backspace - Delete selected nodes
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        deleteSelectedNodes();
        return;
      }

      // Ctrl/Cmd + D - Duplicate
      if ((event.ctrlKey || event.metaKey) && event.key === 'd') {
        event.preventDefault();
        duplicateSelectedNodes();
        return;
      }

      // Ctrl/Cmd + C - Copy
      if ((event.ctrlKey || event.metaKey) && event.key === 'c') {
        // Only prevent default if we have selected nodes (let browser handle text copy otherwise)
        const selectedNodes = getSelectedNodes();
        if (selectedNodes.length > 0) {
          event.preventDefault();
          copySelectedNodes();
        }
        return;
      }

      // Ctrl/Cmd + V - Paste
      if ((event.ctrlKey || event.metaKey) && event.key === 'v') {
        // Only handle paste if we have nodes in clipboard
        if (clipboardRef.current.nodes.length > 0) {
          event.preventDefault();
          pasteNodes();
        }
        return;
      }

      // Ctrl/Cmd + G - Group selected nodes
      if ((event.ctrlKey || event.metaKey) && event.key === 'g' && !event.shiftKey) {
        event.preventDefault();
        onGroupSelection?.();
        return;
      }

      // Ctrl/Cmd + Shift + G - Ungroup selected group
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'G') {
        event.preventDefault();
        const selectedGroups = nodes.filter((n) => n.selected && n.type === 'group');
        if (selectedGroups.length > 0 && onUngroupSelection) {
          selectedGroups.forEach((group) => onUngroupSelection(group.id));
        }
        return;
      }

      // Ctrl/Cmd + Enter - Run workflow
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        if (!isProcessing && onRunWorkflow) {
          onRunWorkflow();
        }
        return;
      }

      // ? - Show keyboard shortcuts overlay
      if (event.key === '?' && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        onShowShortcuts?.();
        return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    deleteSelectedNodes,
    duplicateSelectedNodes,
    copySelectedNodes,
    pasteNodes,
    getSelectedNodes,
    nodes,
    onGroupSelection,
    onUngroupSelection,
    onRunWorkflow,
    isProcessing,
    onShowShortcuts,
  ]);

  return {
    deleteSelectedNodes,
    duplicateSelectedNodes,
    copySelectedNodes,
    pasteNodes,
    groupSelectedNodes: onGroupSelection,
    ungroupSelectedNodes: onUngroupSelection,
  };
};
