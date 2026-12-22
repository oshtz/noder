import { useCallback, useMemo } from 'react';
import type { Node, Edge } from '@xyflow/react';
import { LOCAL_WORKFLOW_KEY } from '../utils/workflowSchema';
import type { Workflow } from './useWorkflowPersistence';
import type { WorkflowTemplate } from '../utils/workflowTemplates';
import { confirmAction, notifyError } from '../utils/appFeedback';
import { logger } from '../utils/logger';

export interface UpdateState {
  supported: boolean;
  currentVersion: string;
  updateStatus: string;
  updateInfo: { version?: string; publishedAt?: string; notes?: string } | null | undefined;
  updatePath: string | null;
  updateError: string | null;
  lastUpdateCheck: number | null;
}

export interface UpdateActions {
  onCheck: () => Promise<unknown>;
  onDownload: (info: unknown) => Promise<string | null>;
  onInstall: () => Promise<void>;
}

export interface SidebarPropsConfig {
  // Workflow state
  activeWorkflow: Workflow | null;
  hasUnsavedChanges: boolean;
  workflowOutputs: unknown[];
  workflowTemplates: WorkflowTemplate[];

  // Actions
  loadWorkflow: (workflow: Workflow, options?: { onBeforeLoad?: () => void }) => Promise<unknown>;
  importWorkflow: (raw: unknown) => Promise<boolean>;
  saveCurrentWorkflow: () => Promise<unknown>;
  saveWorkflow: () => Promise<unknown>;
  exportWorkflow: () => void;
  handleLoadTemplate: (template: WorkflowTemplate) => void;

  // UI state
  sidebarOpen: boolean;
  setSidebarOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setShowWelcome: React.Dispatch<React.SetStateAction<boolean>>;
  setWelcomePinned: React.Dispatch<React.SetStateAction<boolean>>;

  // Node/edge state
  setNodes: React.Dispatch<React.SetStateAction<Node[]>>;
  setEdges: React.Dispatch<React.SetStateAction<Edge[]>>;

  // Database
  database: unknown;

  // Update system
  updateSupported: boolean;
  currentVersion: string;
  updateStatus: string;
  updateInfo: { version?: string; publishedAt?: string; notes?: string } | null | undefined;
  updatePath: string | null;
  updateError: string | null;
  lastUpdateCheck: number | null;
  checkForUpdate: () => Promise<unknown>;
  downloadUpdate: (info?: unknown) => Promise<string | null>;
  installUpdate: () => Promise<void>;
}

export interface SidebarPropsResult {
  sidebarProps: {
    onWorkflowLoad: (workflow: { id: string; name: string }) => Promise<unknown>;
    activeWorkflow: { id: string; name: string } | null;
    hasUnsavedChanges: boolean;
    onSave: () => Promise<void>;
    isOpen: boolean;
    onToggle: () => void;
    workflowOutputs: { id?: string; type?: string; value?: unknown }[];
    database: unknown;
    workflowTemplates: {
      id: string;
      name: string;
      description: string;
      icon: string;
      category: string;
      nodes: unknown[];
      edges: unknown[];
    }[];
    onLoadTemplate: (template: {
      id: string;
      name: string;
      description: string;
      icon: string;
      category: string;
      nodes: unknown[];
      edges: unknown[];
    }) => void;
    onGalleryDragStart: () => void;
    onGalleryDragEnd: () => void;
    updateState: UpdateState;
    updateActions: UpdateActions;
    onSaveWorkflow: () => Promise<unknown>;
    onLoadWorkflow: (e: React.ChangeEvent<HTMLInputElement>) => void;
    onExportWorkflow: () => void;
    onClearWorkflow: () => void;
    onGoHome: () => void;
  };
}

/**
 * Hook that consolidates all Sidebar props into a single object.
 * This reduces the verbosity of the Sidebar component usage in App.tsx.
 */
export function useSidebarProps({
  activeWorkflow,
  hasUnsavedChanges,
  workflowOutputs,
  workflowTemplates,
  loadWorkflow,
  saveCurrentWorkflow,
  saveWorkflow,
  exportWorkflow,
  handleLoadTemplate,
  importWorkflow,
  sidebarOpen,
  setSidebarOpen,
  setShowWelcome,
  setWelcomePinned,
  setNodes,
  setEdges,
  database,
  updateSupported,
  currentVersion,
  updateStatus,
  updateInfo,
  updatePath,
  updateError,
  lastUpdateCheck,
  checkForUpdate,
  downloadUpdate,
  installUpdate,
}: SidebarPropsConfig): SidebarPropsResult {
  const handleClearWorkflow = useCallback(async () => {
    const shouldClear = await confirmAction({
      title: 'Clear Workflow',
      message: 'This will remove everything on the canvas. You can undo it afterwards.',
      confirmLabel: 'Clear',
      tone: 'danger',
    });
    if (!shouldClear) return;

    setNodes([]);
    setEdges([]);
    localStorage.removeItem('noder-nodes');
    localStorage.removeItem('noder-edges');
    localStorage.removeItem(LOCAL_WORKFLOW_KEY);
  }, [setNodes, setEdges]);

  /** Settings > Load Workflow: a workflow file picked from disk. */
  const handleImportFile = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
      const input = event.target;
      const file = input.files?.[0];
      if (!file) return;
      let raw: unknown;
      try {
        raw = JSON.parse(await file.text());
      } catch (error) {
        logger.error('Failed to read workflow file:', error);
        notifyError('This file is not a noder workflow.');
        return;
      } finally {
        // Picking the same file again must fire another change event.
        input.value = '';
      }
      if (await importWorkflow(raw)) {
        setWelcomePinned(false);
        setShowWelcome(false);
      }
    },
    [importWorkflow, setShowWelcome, setWelcomePinned]
  );

  const handleGoHome = useCallback(() => {
    setWelcomePinned(true);
    setShowWelcome(true);
  }, [setWelcomePinned, setShowWelcome]);

  const handleToggle = useCallback(() => {
    setSidebarOpen((prev) => !prev);
  }, [setSidebarOpen]);

  const updateState = useMemo<UpdateState>(
    () => ({
      supported: updateSupported,
      currentVersion,
      updateStatus,
      updateInfo,
      updatePath,
      updateError,
      lastUpdateCheck,
    }),
    [
      updateSupported,
      currentVersion,
      updateStatus,
      updateInfo,
      updatePath,
      updateError,
      lastUpdateCheck,
    ]
  );

  const updateActions = useMemo<UpdateActions>(
    () => ({
      onCheck: checkForUpdate,
      onDownload: downloadUpdate,
      onInstall: installUpdate,
    }),
    [checkForUpdate, downloadUpdate, installUpdate]
  );

  const sidebarProps = useMemo(
    () => ({
      onWorkflowLoad: loadWorkflow as unknown as (workflow: {
        id: string;
        name: string;
      }) => Promise<unknown>,
      activeWorkflow: activeWorkflow as unknown as { id: string; name: string } | null,
      hasUnsavedChanges,
      onSave: async () => {
        await saveCurrentWorkflow();
      },
      isOpen: sidebarOpen,
      onToggle: handleToggle,
      workflowOutputs: workflowOutputs as unknown as {
        id?: string;
        type?: string;
        value?: unknown;
      }[],
      database,
      workflowTemplates: workflowTemplates as unknown as {
        id: string;
        name: string;
        description: string;
        icon: string;
        category: string;
        nodes: unknown[];
        edges: unknown[];
      }[],
      onLoadTemplate: handleLoadTemplate as unknown as (template: {
        id: string;
        name: string;
        description: string;
        icon: string;
        category: string;
        nodes: unknown[];
        edges: unknown[];
      }) => void,
      onGalleryDragStart: () => {},
      onGalleryDragEnd: () => {},
      updateState,
      updateActions,
      onSaveWorkflow: saveWorkflow,
      onLoadWorkflow: (event: React.ChangeEvent<HTMLInputElement>) => void handleImportFile(event),
      onExportWorkflow: exportWorkflow,
      onClearWorkflow: handleClearWorkflow,
      onGoHome: handleGoHome,
    }),
    [
      loadWorkflow,
      activeWorkflow,
      hasUnsavedChanges,
      saveCurrentWorkflow,
      sidebarOpen,
      handleToggle,
      workflowOutputs,
      database,
      workflowTemplates,
      handleLoadTemplate,
      updateState,
      updateActions,
      saveWorkflow,
      handleImportFile,
      exportWorkflow,
      handleClearWorkflow,
      handleGoHome,
    ]
  );

  return { sidebarProps };
}
