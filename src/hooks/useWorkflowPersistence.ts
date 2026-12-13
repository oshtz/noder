import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { Node, Edge, ReactFlowInstance, useUpdateNodeInternals } from '@xyflow/react';
import { invoke, type WorkflowData } from '../types/tauri';
import {
  buildWorkflowDocument,
  migrateWorkflowDocument,
  LOCAL_WORKFLOW_KEY,
  type BuildWorkflowInput,
  type WorkflowDocument,
  type WorkflowMetadata,
} from '../utils/workflowSchema';
import { toSafeWorkflowId } from '../utils/workflowId';
import { sortNodesForReactFlow } from '../utils/createNode';
import { isTauriRuntime } from '../utils/runtime';
import { confirmAction, notifyError, notifySuccess, promptForText } from '../utils/appFeedback';
import { on } from '../utils/eventBus';

import { logger } from '../utils/logger';
// ============================================================================
// Types
// ============================================================================

// Re-export the types from workflowSchema for backward compatibility
export type { WorkflowDocument, WorkflowMetadata };

export interface Workflow {
  id: string;
  name: string;
  data?: WorkflowDocument;
}

export interface WorkflowHistoryEntry {
  id: string;
  name: string;
  timestamp: number;
}

export interface MigrationErrorsRef {
  current: string[];
}

export interface LoadWorkflowOptions {
  onBeforeLoad?: () => void;
  onAfterLoad?: (workflow: Workflow) => void;
}

export interface UseWorkflowPersistenceOptions {
  nodes: Node[];
  edges: Edge[];
  setNodes: (nodes: Node[] | ((nodes: Node[]) => Node[])) => void;
  setEdges: (edges: Edge[] | ((edges: Edge[]) => Edge[])) => void;
  setValidationErrors: (errors: string[]) => void;
  reactFlowInstance: ReactFlowInstance | null;
  prepareEdges: (edges: Edge[], nodes: Node[], migrationErrorsRef: MigrationErrorsRef) => Edge[];
  /**
   * Edges loaded at startup that have not been put on the canvas yet. While
   * it is non-empty the canvas is still loading, so the local draft is not
   * rewritten (it would lose those edges).
   */
  pendingEdgesRef?: React.MutableRefObject<Edge[]>;
}

export interface UseWorkflowPersistenceReturn {
  // State
  activeWorkflow: Workflow | null;
  hasUnsavedChanges: boolean;
  openWorkflows: Workflow[];
  workflowMetadata: WorkflowMetadata | null;

  // Setters
  setActiveWorkflow: React.Dispatch<React.SetStateAction<Workflow | null>>;
  setHasUnsavedChanges: React.Dispatch<React.SetStateAction<boolean>>;
  setOpenWorkflows: React.Dispatch<React.SetStateAction<Workflow[]>>;
  setWorkflowMetadata: React.Dispatch<React.SetStateAction<WorkflowMetadata | null>>;

  // Functions
  saveWorkflow: () => Promise<void>;
  loadWorkflow: (
    workflow: Workflow | WorkflowDocument,
    options?: LoadWorkflowOptions
  ) => Promise<void>;
  saveCurrentWorkflow: () => Promise<WorkflowDocument | null>;
  restoreWorkflowVersion: (versionId: string) => Promise<void>;
  exportWorkflow: () => void;
  prepareWorkflowData: (
    id: string | undefined | null,
    name: string | undefined | null
  ) => BuildWorkflowInput;
  appendWorkflowHistory: (entry: WorkflowHistoryEntry) => void;
  getWorkflowHistory: () => WorkflowHistoryEntry[];
}

// ============================================================================
// Constants
// ============================================================================

const WORKFLOW_HISTORY_KEY = 'noder-workflow-history';
const WORKFLOW_HISTORY_LIMIT = 50;

/** Prefix of the backend error for a name that is already taken. */
export const WORKFLOW_EXISTS_PREFIX = 'WORKFLOW_EXISTS:';

/** Emitted (by the sidebar) after a saved workflow was renamed on disk. */
export const WORKFLOW_RENAMED_EVENT = 'workflowRenamed';
export const WORKFLOW_DELETED_EVENT = 'workflowDeleted';

export interface WorkflowRenamedDetail {
  oldId: string;
  newId: string;
  newName: string;
}

/** How long the canvas must be quiet before the local draft is written. */
const LOCAL_DRAFT_DEBOUNCE_MS = 400;
/** How long the canvas must be quiet before "unsaved changes" is recomputed. */
const DIRTY_CHECK_DEBOUNCE_MS = 250;

/** Older builds kept the draft under these keys as well. */
const LEGACY_DRAFT_KEYS = ['noder-nodes', 'noder-edges'];

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Read workflow history from localStorage
 */
const readWorkflowHistory = (): WorkflowHistoryEntry[] => {
  try {
    const raw = localStorage.getItem(WORKFLOW_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    logger.warn('[History] Failed to read workflow history:', error);
    return [];
  }
};

/**
 * Write workflow history to localStorage
 */
const writeWorkflowHistory = (entries: WorkflowHistoryEntry[]): void => {
  try {
    localStorage.setItem(WORKFLOW_HISTORY_KEY, JSON.stringify(entries));
  } catch (error) {
    logger.warn('[History] Failed to write workflow history:', error);
  }
};

export const isWorkflowExistsError = (error: unknown): boolean =>
  String((error as { message?: unknown })?.message ?? error).includes(WORKFLOW_EXISTS_PREFIX);

/**
 * Node data as it should be stored: without the state of a run in progress
 * and without previews that are rebuilt on load.
 */
const sanitizeNodesForSave = (nodes: Node[], { dropOutputs = false } = {}): Node[] =>
  nodes.map((node) => ({
    ...node,
    // Selection, drag state and measured sizes belong to the canvas, not the workflow.
    measured: undefined,
    selected: undefined,
    dragging: undefined,
    resizing: undefined,
    data: {
      ...node.data,
      convertedSrc: undefined,
      isProcessing: undefined,
      isStreaming: undefined,
      runProgress: undefined,
      ...(dropOutputs
        ? {
            output: undefined,
            outputs: undefined,
            outputKey: undefined,
            outputIsList: undefined,
            outputItemKeys: undefined,
            outputFiles: undefined,
            outputTimes: undefined,
            selectedOutputIndex: undefined,
            resolvedItems: undefined,
            uploads: undefined,
          }
        : {}),
    },
  }));

/** The parts of a document that count as "the workflow changed". */
const normalizeForComparison = (doc: WorkflowDocument | undefined): string =>
  JSON.stringify({
    id: doc?.id,
    name: doc?.name,
    schema: doc?.schema,
    version: doc?.version,
    nodes: doc?.nodes || [],
    edges: doc?.edges || [],
    metadata: { ...(doc?.metadata || {}), updatedAt: undefined },
    viewport: doc?.viewport,
    outputs: doc?.outputs || [],
  });

// ============================================================================
// Hook Implementation
// ============================================================================

/**
 * Custom hook for managing workflow persistence
 * Handles saving, loading, and auto-saving workflows to both local storage and the file system
 */
export function useWorkflowPersistence({
  nodes,
  edges,
  setNodes,
  setEdges,
  setValidationErrors,
  reactFlowInstance,
  prepareEdges,
  pendingEdgesRef,
}: UseWorkflowPersistenceOptions): UseWorkflowPersistenceReturn {
  // Hook to force ReactFlow to update node internals (recalculate handle positions)
  const updateNodeInternals = useUpdateNodeInternals();

  // State
  const [activeWorkflow, setActiveWorkflow] = useState<Workflow | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [openWorkflows, setOpenWorkflows] = useState<Workflow[]>([]);
  const [workflowMetadata, setWorkflowMetadata] = useState<WorkflowMetadata | null>(null);

  // Refs for close handler
  const saveCurrentWorkflowRef = useRef<(() => Promise<WorkflowDocument | null>) | null>(null);
  const activeWorkflowRef = useRef<Workflow | null>(null);
  const hasUnsavedChangesRef = useRef(false);
  const isClosingRef = useRef(false);

  /**
   * Prepare workflow data for saving
   */
  const prepareWorkflowData = useCallback(
    (id: string | undefined | null, name: string | undefined | null): BuildWorkflowInput => {
      const processedNodes = sanitizeNodesForSave(nodes).map((node, index) => ({
        ...node,
        data: {
          ...node.data,
          executionOrder: (node.data?.executionOrder as number) ?? index + 1,
        },
      }));

      const processedEdges = edges.map((edge) => ({
        ...edge,
        selected: undefined,
        type: 'custom',
        animated: false,
        data: {
          ...edge.data,
          isProcessing: false,
        },
      }));

      const viewport = reactFlowInstance
        ? reactFlowInstance.getViewport()
        : { x: 0, y: 0, zoom: 1 };

      return {
        id: id || name || undefined,
        name: name || id || undefined,
        nodes: processedNodes,
        edges: processedEdges,
        viewport,
        metadata: {
          ...workflowMetadata,
          name: name || id || workflowMetadata?.name,
        },
      };
    },
    [edges, nodes, reactFlowInstance, workflowMetadata]
  );

  /**
   * Save workflow with a name prompt
   */
  const saveWorkflow = useCallback(async (): Promise<void> => {
    const workflowName = await promptForText({
      title: 'Save Workflow',
      message: 'Name this workflow before saving it.',
      confirmLabel: 'Save',
      required: true,
    });
    if (!workflowName) return;
    const trimmedName = workflowName.trim();
    if (!trimmedName) return;
    const workflowId = toSafeWorkflowId(trimmedName);

    try {
      const workflowData = prepareWorkflowData(workflowId, trimmedName);
      const document = buildWorkflowDocument(workflowData);
      const data = document as unknown as WorkflowData;

      // Saving under the open workflow's own name updates it. Any other name
      // must not silently replace a workflow that already has it.
      const isOwnName = activeWorkflowRef.current?.id === workflowId;
      try {
        await invoke('save_workflow', { name: trimmedName, data, overwrite: isOwnName });
      } catch (error) {
        if (!isWorkflowExistsError(error)) throw error;
        const shouldReplace = await confirmAction({
          title: 'Replace Workflow',
          message: `A workflow named "${trimmedName}" already exists. Replace it with the current canvas?`,
          confirmLabel: 'Replace',
          tone: 'danger',
        });
        if (!shouldReplace) return;
        await invoke('save_workflow', { name: trimmedName, data, overwrite: true });
      }
      setWorkflowMetadata(document.metadata || null);
      const savedWorkflow: Workflow = {
        name: trimmedName,
        id: workflowId,
        data: document,
      };
      setActiveWorkflow(savedWorkflow);
      setOpenWorkflows((prev) => {
        const existingIndex = prev.findIndex((w) => w.id === savedWorkflow.id);
        if (existingIndex !== -1) {
          const updated = [...prev];
          updated[existingIndex] = savedWorkflow;
          return updated;
        }
        return [...prev, savedWorkflow];
      });
      setHasUnsavedChanges(false);
      notifySuccess(`Saved "${trimmedName}".`, 'Workflow Saved');
    } catch (error) {
      logger.error('Failed to save workflow:', error);
      notifyError('Failed to save workflow. Please try again.');
    }
  }, [prepareWorkflowData]);

  /**
   * Export workflow to a JSON file
   */
  const exportWorkflow = useCallback((): void => {
    try {
      const workflowName = activeWorkflow?.name || workflowMetadata?.name || 'workflow';
      const workflowData = prepareWorkflowData(
        activeWorkflow?.id || workflowMetadata?.id,
        workflowName
      );
      const workflowDoc = buildWorkflowDocument(workflowData);

      // Create a blob with the workflow data
      const jsonString = JSON.stringify(workflowDoc, null, 2);
      const blob = new Blob([jsonString], { type: 'application/json' });

      // Create a download link and trigger it
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${workflowName.replace(/[^a-z0-9]/gi, '-').toLowerCase()}-${Date.now()}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      logger.debug('[Export] Workflow exported successfully:', workflowName);
      notifySuccess(`Exported "${workflowName}".`, 'Workflow Exported');
    } catch (error) {
      logger.error('[Export] Failed to export workflow:', error);
      notifyError('Failed to export workflow. Please try again.');
    }
  }, [activeWorkflow, workflowMetadata, prepareWorkflowData]);

  /**
   * Save the current active workflow
   */
  const saveCurrentWorkflow = useCallback(async (): Promise<WorkflowDocument | null> => {
    if (!activeWorkflow) return null;

    try {
      const workflowData = prepareWorkflowData(activeWorkflow.id, activeWorkflow.name);
      const document = buildWorkflowDocument(workflowData);

      await invoke('save_workflow', {
        name: activeWorkflow.name,
        data: document as unknown as WorkflowData,
      });
      setWorkflowMetadata(document.metadata || null);
      setActiveWorkflow((prev) => {
        if (prev && prev.id === activeWorkflow.id) {
          return { ...prev, data: document };
        }
        return prev;
      });

      setOpenWorkflows((prev) => {
        const existingIndex = prev.findIndex((w) => w.id === activeWorkflow.id);
        if (existingIndex !== -1) {
          const updated = [...prev];
          const existingWorkflow = prev[existingIndex];
          if (existingWorkflow) {
            updated[existingIndex] = { ...existingWorkflow, ...activeWorkflow, data: document };
          }
          return updated;
        }
        return [...prev, { ...activeWorkflow, data: document }];
      });

      setHasUnsavedChanges(false);
      return document;
    } catch (error) {
      logger.error('Failed to save workflow:', error);
      return null;
    }
  }, [activeWorkflow, prepareWorkflowData]);

  const applyWorkflow = useCallback(
    (normalizedWorkflow: Required<Workflow>, onAfterLoad?: LoadWorkflowOptions['onAfterLoad']) => {
      const migrated = normalizedWorkflow.data;
      // Edges still waiting from startup belong to the canvas being replaced.
      if (pendingEdgesRef) pendingEdgesRef.current = [];

      // Load the selected workflow
      const migrationErrorsRef: MigrationErrorsRef = { current: [] };
      const processedEdges = prepareEdges(
        migrated.edges || [],
        migrated.nodes || [],
        migrationErrorsRef
      );

      // Sort nodes to ensure parent/group nodes come before children (React Flow requirement)
      // Set nodes first, edges are deferred to allow Handle components to mount
      setNodes(sortNodesForReactFlow(migrated.nodes || []));
      setValidationErrors(migrationErrorsRef.current || []);
      setWorkflowMetadata({
        ...migrated.metadata,
        name: migrated.metadata?.name || normalizedWorkflow.name,
      });
      setActiveWorkflow(normalizedWorkflow);
      setOpenWorkflows((prev) => {
        const existingIndex = prev.findIndex((w) => w.id === normalizedWorkflow.id);
        if (existingIndex !== -1) {
          const updated = [...prev];
          updated[existingIndex] = normalizedWorkflow;
          return updated;
        }
        return [...prev, normalizedWorkflow];
      });
      setHasUnsavedChanges(false);

      // Defer edge setting to allow Handle components to mount in DOM
      // This prevents ReactFlow "handle not found" errors
      return new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          // Force ReactFlow to register handles in its internal store
          const nodeIds = (migrated.nodes || []).map((n: Node) => n.id);
          nodeIds.forEach((id: string) => updateNodeInternals(id));

          // Set edges after handles are registered
          requestAnimationFrame(() => {
            setEdges(processedEdges);

            // Restore viewport (zoom and position) if available
            if (migrated.viewport && reactFlowInstance) {
              reactFlowInstance.setViewport(migrated.viewport, { duration: 800 });
            }

            // Call afterLoad callback
            if (onAfterLoad) {
              onAfterLoad(normalizedWorkflow);
            }
            resolve();
          });
        });
      });
    },
    [
      prepareEdges,
      setNodes,
      setEdges,
      setValidationErrors,
      reactFlowInstance,
      updateNodeInternals,
      pendingEdgesRef,
    ]
  );

  /**
   * Load a workflow
   */
  const loadWorkflow = useCallback(
    async (
      workflow: Workflow | WorkflowDocument,
      options: LoadWorkflowOptions = {}
    ): Promise<void> => {
      const { onBeforeLoad, onAfterLoad } = options;

      // Type guard to check if it's a Workflow with id
      const workflowId =
        (workflow as Workflow).id ||
        (workflow as WorkflowDocument).id ||
        (workflow as Workflow).name;

      if (workflowId && workflowId === activeWorkflowRef.current?.id) return;

      // Call beforeLoad callback (e.g., to hide welcome screen)
      if (onBeforeLoad) {
        onBeforeLoad();
      }

      // Auto-save current workflow before switching
      if (activeWorkflowRef.current && !(await saveCurrentWorkflow())) {
        notifyError('Could not save this workflow. Your canvas is still open.');
        return;
      }

      const workflowData = (workflow as Workflow).data || workflow;
      const migrated = migrateWorkflowDocument(workflowData as WorkflowDocument);
      const workflowName =
        (workflow as Workflow).name ||
        (workflow as WorkflowDocument).name ||
        migrated.name ||
        migrated.metadata?.name ||
        'Untitled';

      const normalizedWorkflow = {
        id: workflow.id || migrated.id || workflowName,
        name: workflowName,
        data: migrated,
      };

      await applyWorkflow(normalizedWorkflow, onAfterLoad);
    },
    [saveCurrentWorkflow, applyWorkflow]
  );

  const restoreWorkflowVersion = useCallback(
    async (versionId: string) => {
      if (!activeWorkflow || activeWorkflowRef.current?.id !== activeWorkflow.id) {
        throw new Error('Open a saved workflow before restoring a version.');
      }
      const { id, name } = activeWorkflow;
      // Load first. Saving the current canvas may rotate the oldest version out.
      const snapshot = await invoke('load_workflow_version', { id, versionId });
      const data = snapshot.data;
      if (
        snapshot.id !== id ||
        !Array.isArray(data?.nodes) ||
        !Array.isArray(data.edges) ||
        data.nodes.some((node) => !node || typeof node !== 'object' || !('id' in node)) ||
        data.edges.some(
          (edge) => !edge || typeof edge !== 'object' || !('source' in edge) || !('target' in edge)
        )
      ) {
        throw new Error('This version is damaged or belongs to another workflow.');
      }
      const document = migrateWorkflowDocument(data);
      document.id = id;
      document.name = name;
      document.metadata = { ...document.metadata, name };
      if (activeWorkflowRef.current?.id !== id || !(await saveCurrentWorkflow())) {
        throw new Error('Could not save the current canvas. Nothing was restored.');
      }
      if (activeWorkflowRef.current?.id !== id) throw new Error('The open workflow changed.');
      await invoke('save_workflow', {
        name,
        data: document as unknown as WorkflowData,
        overwrite: true,
      });
      await applyWorkflow({ id, name, data: document });
    },
    [activeWorkflow, saveCurrentWorkflow, applyWorkflow]
  );

  /**
   * Append to workflow history
   */
  const appendWorkflowHistory = useCallback((entry: WorkflowHistoryEntry): void => {
    const history = readWorkflowHistory();
    const next = [entry, ...history].slice(0, WORKFLOW_HISTORY_LIMIT);
    writeWorkflowHistory(next);
  }, []);

  /**
   * Get workflow history
   */
  const getWorkflowHistory = useCallback((): WorkflowHistoryEntry[] => {
    return readWorkflowHistory();
  }, []);

  // Track changes to nodes and edges for the unsaved changes indicator. The
  // comparison serializes the whole canvas, so it runs once the canvas has
  // been quiet for a moment instead of on every drag frame or keystroke.
  const savedEntryData = useMemo(() => {
    if (!activeWorkflow) return undefined;
    return openWorkflows.find((w) => w.id === activeWorkflow.id || w.name === activeWorkflow.name)
      ?.data;
  }, [activeWorkflow, openWorkflows]);
  const savedComparable = useMemo(
    () => (savedEntryData ? normalizeForComparison(savedEntryData) : null),
    [savedEntryData]
  );

  useEffect(() => {
    if (!activeWorkflow || savedComparable === null) return undefined;

    const timer = setTimeout(() => {
      const currentDocument = buildWorkflowDocument(
        prepareWorkflowData(activeWorkflow.id, activeWorkflow.name)
      );
      setHasUnsavedChanges(normalizeForComparison(currentDocument) !== savedComparable);
    }, DIRTY_CHECK_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [activeWorkflow, savedComparable, prepareWorkflowData]);

  // A workflow renamed on disk keeps being the open workflow, under its new name.
  useEffect(() => {
    return on(WORKFLOW_RENAMED_EVENT, (event) => {
      const detail = (event as { detail?: WorkflowRenamedDetail }).detail;
      if (!detail?.oldId || !detail.newId) return;
      const renamed = (workflow: Workflow): Workflow =>
        workflow.id === detail.oldId
          ? {
              ...workflow,
              id: detail.newId,
              name: detail.newName,
              data: workflow.data
                ? { ...workflow.data, id: detail.newId, name: detail.newName }
                : workflow.data,
            }
          : workflow;
      setActiveWorkflow((prev) => (prev ? renamed(prev) : prev));
      setOpenWorkflows((prev) => prev.map(renamed));
    });
  }, []);

  // Switching away from a deleted workflow must not auto-save it back to disk.
  useEffect(
    () =>
      on<string>(WORKFLOW_DELETED_EVENT, ({ detail: id }) => {
        setOpenWorkflows((prev) => prev.filter((workflow) => workflow.id !== id));
        if (activeWorkflowRef.current?.id !== id) return;
        activeWorkflowRef.current = null;
        saveCurrentWorkflowRef.current = null;
        setActiveWorkflow(null);
        setWorkflowMetadata(null);
        setHasUnsavedChanges(false);
      }),
    []
  );

  // Keep refs in sync
  useEffect(() => {
    saveCurrentWorkflowRef.current = saveCurrentWorkflow;
  }, [saveCurrentWorkflow]);

  useEffect(() => {
    activeWorkflowRef.current = activeWorkflow;
  }, [activeWorkflow]);

  useEffect(() => {
    hasUnsavedChangesRef.current = hasUnsavedChanges;
  }, [hasUnsavedChanges]);

  // Keep workflow metadata name aligned with active workflow name
  useEffect(() => {
    if (activeWorkflow?.name) {
      setWorkflowMetadata((prev) => ({
        ...prev,
        name: activeWorkflow.name,
      }));
    }
  }, [activeWorkflow]);

  // Window close handler - auto-save before closing
  useEffect(() => {
    if (!isTauriRuntime()) return undefined;

    let removeCloseListener: (() => void) | undefined;
    let closeWindow: (() => Promise<void>) | undefined;
    let disposed = false;

    const registerCloseHandler = async (): Promise<void> => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        if (disposed) return;
        const appWindow = getCurrentWindow();
        closeWindow = () => appWindow.close();
        removeCloseListener = await appWindow.onCloseRequested(async (event) => {
          if (isClosingRef.current) return;
          isClosingRef.current = true;
          try {
            event.preventDefault();
            await saveCurrentWorkflowRef.current?.();
          } catch (error) {
            logger.error('Failed to save workflow before close:', error);
          } finally {
            if (removeCloseListener) {
              removeCloseListener();
              removeCloseListener = undefined;
            }
            await closeWindow?.();
          }
        });
      } catch (error) {
        logger.error('Failed to register close handler:', error);
      }
    };

    registerCloseHandler();

    const handleBeforeUnload = (e: BeforeUnloadEvent): string | void => {
      // Best effort to persist the active workflow when the window is about to unload
      if (activeWorkflowRef.current) {
        saveCurrentWorkflowRef.current?.();
      }

      if (hasUnsavedChangesRef.current) {
        e.preventDefault();
        const message = 'You have unsaved changes. Are you sure you want to leave?';
        e.returnValue = message;
        return message;
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      disposed = true;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      if (removeCloseListener) {
        removeCloseListener();
      }
    };
  }, []);

  // Keep a local draft of the canvas so it survives a restart. One document,
  // written once the canvas has been quiet for a moment.
  const draftStateRef = useRef({ nodes, edges, workflowMetadata, activeWorkflow });
  draftStateRef.current = { nodes, edges, workflowMetadata, activeWorkflow };

  const writeLocalDraft = useCallback((): void => {
    // Startup: the stored edges are not on the canvas yet. Writing now would
    // replace them with nothing.
    if (pendingEdgesRef && pendingEdgesRef.current.length > 0) return;

    const current = draftStateRef.current;
    const buildDraft = (dropOutputs: boolean): string =>
      JSON.stringify(
        buildWorkflowDocument({
          id: current.activeWorkflow?.id || current.workflowMetadata?.id,
          name: current.activeWorkflow?.name || current.workflowMetadata?.name || 'Local Draft',
          nodes: sanitizeNodesForSave(current.nodes, { dropOutputs }),
          edges: current.edges,
          metadata: current.workflowMetadata || undefined,
        })
      );

    try {
      localStorage.setItem(LOCAL_WORKFLOW_KEY, buildDraft(false));
    } catch (error) {
      // Usually the storage quota (inline images in outputs). The graph
      // itself matters more than its outputs.
      logger.warn('Failed to persist local workflow document, retrying without outputs:', error);
      try {
        localStorage.setItem(LOCAL_WORKFLOW_KEY, buildDraft(true));
      } catch (retryError) {
        logger.error('Failed to persist local workflow document:', retryError);
        return;
      }
    }

    try {
      LEGACY_DRAFT_KEYS.forEach((key) => localStorage.removeItem(key));
    } catch {
      // Not being able to clean up old keys is harmless.
    }
  }, [pendingEdgesRef]);

  // Progress events can postpone the usual draft write for the entire batch.
  // Save its recovery key as soon as it appears and clear it on completion.
  const previousBatches = useRef('');
  useEffect(() => {
    const batches = nodes
      .filter((node) => node.data.pendingBatch)
      .map((node) => JSON.stringify(node.data.pendingBatch))
      .join();
    if (batches !== previousBatches.current) {
      previousBatches.current = batches;
      writeLocalDraft();
      return;
    }
    const timer = setTimeout(writeLocalDraft, LOCAL_DRAFT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [nodes, edges, workflowMetadata, activeWorkflow, writeLocalDraft]);

  // Do not lose the last moments of work when the window goes away.
  useEffect(() => {
    window.addEventListener('pagehide', writeLocalDraft);
    window.addEventListener('beforeunload', writeLocalDraft);
    return () => {
      window.removeEventListener('pagehide', writeLocalDraft);
      window.removeEventListener('beforeunload', writeLocalDraft);
      writeLocalDraft();
    };
  }, [writeLocalDraft]);

  return {
    // State
    activeWorkflow,
    hasUnsavedChanges,
    openWorkflows,
    workflowMetadata,

    // Setters
    setActiveWorkflow,
    setHasUnsavedChanges,
    setOpenWorkflows,
    setWorkflowMetadata,

    // Functions
    saveWorkflow,
    loadWorkflow,
    restoreWorkflowVersion,
    saveCurrentWorkflow,
    exportWorkflow,
    prepareWorkflowData,
    appendWorkflowHistory,
    getWorkflowHistory,
  };
}
