import { useCallback } from 'react';
import type { Node, Edge, ReactFlowInstance } from '@xyflow/react';
import { useUpdateNodeInternals } from '@xyflow/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '../utils/eventBus';
import { isTauriRuntime } from '../utils/runtime';
import { toSafeWorkflowId } from '../utils/workflowId';
import { buildWorkflowDocument } from '../utils/workflowSchema';
import { applyTemplate } from '../utils/workflowTemplates';
import { markEdgeGlows } from '../utils/workflowHelpers';
import type { WorkflowDocument } from '../utils/workflowSchema';
import type { TemplateInputValues, WorkflowTemplate } from '../utils/workflowTemplates';
import { isWorkflowExistsError, type Workflow } from './useWorkflowPersistence';

import { logger } from '../utils/logger';
export interface WelcomeHandlersConfig {
  setShowWelcome: React.Dispatch<React.SetStateAction<boolean>>;
  setWelcomePinned: React.Dispatch<React.SetStateAction<boolean>>;
  setHideEmptyHint: React.Dispatch<React.SetStateAction<boolean>>;
  setSidebarOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setNodes: React.Dispatch<React.SetStateAction<Node[]>>;
  setEdges: React.Dispatch<React.SetStateAction<Edge[]>>;
  loadWorkflow: (workflow: Workflow, options?: { onBeforeLoad?: () => void }) => Promise<unknown>;
  /** Saves or gives up what is on the canvas; false when it has to stay. */
  releaseCanvas: () => Promise<boolean>;
  /** Makes what is about to be shown a new document, separate from the open workflow. */
  startDraft: (nodes: Node[], edges: Edge[]) => void;
  handleRemoveNode: (nodeId: string) => Promise<void>;
  reactFlowInstance: ReactFlowInstance | null;
  openNodeSelectorAt: (event?: React.MouseEvent<HTMLButtonElement>) => void;
}

export interface WelcomeHandlersResult {
  handleCreateWorkflowFromWelcome: (requestedName?: string) => Promise<void>;
  handleBuildWithAI: () => void;
  handleStartFromScratch: (event?: React.MouseEvent<HTMLButtonElement>) => void;
  handleLoadWorkflowFromWelcome: (workflow?: Workflow) => Promise<void>;
  handleLoadTemplate: (
    template: WorkflowTemplate,
    inputValues?: TemplateInputValues
  ) => Promise<void>;
}

export function useWelcomeHandlers({
  setShowWelcome,
  setWelcomePinned,
  setHideEmptyHint,
  setSidebarOpen,
  setNodes,
  setEdges,
  loadWorkflow,
  releaseCanvas,
  startDraft,
  handleRemoveNode,
  reactFlowInstance,
  openNodeSelectorAt,
}: WelcomeHandlersConfig): WelcomeHandlersResult {
  const updateNodeInternals = useUpdateNodeInternals();

  const handleCreateWorkflowFromWelcome = useCallback(
    async (requestedName?: string): Promise<void> => {
      // Before the new file is created, so cancelling leaves nothing behind.
      if (!(await releaseCanvas())) return;
      setShowWelcome(false);
      setWelcomePinned(false);

      let existingIds: string[] = [];
      if (isTauriRuntime()) {
        try {
          const workflowsList = (await invoke('list_workflows')) as Workflow[];
          existingIds = Array.isArray(workflowsList) ? workflowsList.map((wf) => wf.id) : [];
        } catch (error) {
          logger.error('Failed to list workflows:', error);
        }
      }

      const trimmedName = typeof requestedName === 'string' ? requestedName.trim() : '';
      const baseName = trimmedName || 'Untitled Workflow';
      let uniqueName = baseName;
      let uniqueId = toSafeWorkflowId(uniqueName);
      let counter = 2;
      while (existingIds.includes(uniqueId)) {
        uniqueName = `${baseName} ${counter}`;
        uniqueId = toSafeWorkflowId(uniqueName);
        counter += 1;
      }

      const buildNewWorkflow = (): { id: string; name: string; data: WorkflowDocument } => ({
        id: uniqueId,
        name: uniqueName,
        data: buildWorkflowDocument({ id: uniqueId, name: uniqueName, nodes: [], edges: [] }),
      });
      let newWorkflow = buildNewWorkflow();

      if (isTauriRuntime()) {
        // Never replace an existing workflow with a new empty one: if the name
        // turns out to be taken (names differing only in case share a file),
        // move on to the next free name.
        for (let attempt = 0; attempt < 20; attempt += 1) {
          try {
            await invoke('save_workflow', {
              name: newWorkflow.name,
              data: newWorkflow.data,
              overwrite: false,
            });
            break;
          } catch (error) {
            if (!isWorkflowExistsError(error)) {
              logger.error('Failed to create workflow:', error);
              break;
            }
            uniqueName = `${baseName} ${counter}`;
            uniqueId = toSafeWorkflowId(uniqueName);
            counter += 1;
            newWorkflow = buildNewWorkflow();
          }
        }
      }

      await loadWorkflow(newWorkflow);
      reactFlowInstance?.setViewport({ x: 0, y: 0, zoom: 1 }, { duration: 500 });
    },
    [loadWorkflow, releaseCanvas, reactFlowInstance, setShowWelcome, setWelcomePinned]
  );

  const handleBuildWithAI = useCallback((): void => {
    setShowWelcome(false);
    setWelcomePinned(false);
    setHideEmptyHint(true);
    emit('assistantOpen');
  }, [setShowWelcome, setWelcomePinned, setHideEmptyHint]);

  const handleStartFromScratch = useCallback(
    (event?: React.MouseEvent<HTMLButtonElement>): void => {
      setShowWelcome(false);
      setWelcomePinned(false);
      setHideEmptyHint(true);
      openNodeSelectorAt(event);
    },
    [openNodeSelectorAt, setShowWelcome, setWelcomePinned, setHideEmptyHint]
  );

  const handleLoadWorkflowFromWelcome = useCallback(
    async (workflow?: Workflow): Promise<void> => {
      setShowWelcome(false);
      setWelcomePinned(false);

      if (workflow?.id) {
        if (!isTauriRuntime()) {
          await loadWorkflow(workflow);
          return;
        }

        try {
          const loadedData = (await invoke('load_workflow', { id: workflow.id })) as
            | { data?: WorkflowDocument }
            | WorkflowDocument;
          const workflowData =
            'data' in loadedData && loadedData.data
              ? loadedData.data
              : (loadedData as WorkflowDocument);
          await loadWorkflow({ id: workflow.id, name: workflow.name, data: workflowData });
        } catch (error) {
          logger.error('Failed to load workflow from welcome screen:', error);
          setSidebarOpen(true);
        }
      } else {
        setSidebarOpen(true);
      }
    },
    [loadWorkflow, setShowWelcome, setWelcomePinned, setSidebarOpen]
  );

  const handleLoadTemplate = useCallback(
    async (template: WorkflowTemplate, inputValues?: TemplateInputValues): Promise<void> => {
      if (!(await releaseCanvas())) return;
      setShowWelcome(false);
      setWelcomePinned(false);
      setNodes([]);
      setEdges([]);

      const { nodes: templateNodes, edges: templateEdges } = applyTemplate(
        template,
        handleRemoveNode,
        inputValues
      );

      startDraft(templateNodes as Node[], templateEdges as Edge[]);

      // Set nodes first, then update node internals and set edges
      setNodes(templateNodes as Node[]);

      // Use requestAnimationFrame to ensure Handle components have mounted in DOM
      requestAnimationFrame(() => {
        // Force ReactFlow to register handles in its internal store
        const nodeIds = templateNodes.map((n: Node) => n.id);
        nodeIds.forEach((id: string) => updateNodeInternals(id));

        // Set edges after handles are registered
        requestAnimationFrame(() => {
          setEdges(markEdgeGlows(templateEdges as Edge[]));
          requestAnimationFrame(() => {
            reactFlowInstance?.fitView({ padding: 0.2, duration: 800 });
          });
        });
      });
    },
    [
      releaseCanvas,
      startDraft,
      handleRemoveNode,
      reactFlowInstance,
      setShowWelcome,
      setWelcomePinned,
      setNodes,
      setEdges,
      updateNodeInternals,
    ]
  );

  return {
    handleCreateWorkflowFromWelcome,
    handleBuildWithAI,
    handleStartFromScratch,
    handleLoadWorkflowFromWelcome,
    handleLoadTemplate,
  };
}
