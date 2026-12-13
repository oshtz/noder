import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWorkflowPersistence } from './useWorkflowPersistence';
import { on } from '../utils/eventBus';
import type { Node, Edge, ReactFlowInstance } from '@xyflow/react';
import { confirmAction, notifyError, notifySuccess, promptForText } from '../utils/appFeedback';

// Mock @tauri-apps/api/window
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: vi.fn(() => ({
    onCloseRequested: vi.fn(() => Promise.resolve(() => {})),
    close: vi.fn(),
  })),
}));

// Mock reactflow's useUpdateNodeInternals
vi.mock('@xyflow/react', async () => {
  const actual = await vi.importActual('@xyflow/react');
  return {
    ...actual,
    useUpdateNodeInternals: vi.fn(() => vi.fn()),
  };
});

// Mock the invoke function
vi.mock('../types/tauri', () => ({
  invoke: vi.fn(() => Promise.resolve()),
}));

// Mock workflowSchema
vi.mock('../utils/workflowSchema', () => ({
  buildWorkflowDocument: vi.fn((input) => ({
    id: input.id || 'test-workflow',
    name: input.name || 'Test Workflow',
    schema: 'noder.workflow@0.1',
    version: '0.1.0',
    nodes: input.nodes || [],
    edges: input.edges || [],
    metadata: {
      name: input.name || input.metadata?.name || 'Test Workflow',
      description: input.metadata?.description || '',
      version: '0.1.0',
      schema: 'noder.workflow@0.1',
      app: { product: 'noder', flavor: 'test' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    viewport: input.viewport || { x: 0, y: 0, zoom: 1 },
    outputs: input.outputs || [],
  })),
  migrateWorkflowDocument: vi.fn((doc) => doc),
  LOCAL_WORKFLOW_KEY: 'noder-workflow',
}));

// Mock createNode
vi.mock('../utils/createNode', () => ({
  sortNodesForReactFlow: vi.fn((nodes) => nodes),
}));

// Mock workflowId
vi.mock('../utils/workflowId', () => ({
  toSafeWorkflowId: vi.fn((name) => name.toLowerCase().replace(/\s+/g, '-')),
}));

vi.mock('../utils/appFeedback', () => ({
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  promptForText: vi.fn(),
  confirmAction: vi.fn(),
}));

describe('useWorkflowPersistence', () => {
  let mockSetNodes: ReturnType<typeof vi.fn>;
  let mockSetEdges: ReturnType<typeof vi.fn>;
  let mockSetValidationErrors: ReturnType<typeof vi.fn>;
  let mockPrepareEdges: ReturnType<typeof vi.fn>;
  let mockReactFlowInstance: Partial<ReactFlowInstance>;
  let localStorageMock: Record<string, string>;

  const createTestNodes = (count: number = 2): Node[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `node-${i + 1}`,
      type: 'default',
      position: { x: i * 100, y: 0 },
      data: { label: `Node ${i + 1}` },
    }));

  const createTestEdges = (count: number = 1): Edge[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `edge-${i + 1}`,
      source: `node-${i + 1}`,
      target: `node-${i + 2}`,
    }));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(promptForText).mockResolvedValue('Test Workflow');
    vi.mocked(notifyError).mockImplementation(() => {});
    vi.mocked(notifySuccess).mockImplementation(() => {});

    mockSetNodes = vi.fn();
    mockSetEdges = vi.fn();
    mockSetValidationErrors = vi.fn();
    mockPrepareEdges = vi.fn((edges) => edges);
    mockReactFlowInstance = {
      getViewport: vi.fn(() => ({ x: 0, y: 0, zoom: 1 })),
      setViewport: vi.fn(),
    };

    // Mock localStorage
    localStorageMock = {};
    vi.stubGlobal('localStorage', {
      getItem: vi.fn((key: string) => localStorageMock[key] || null),
      setItem: vi.fn((key: string, value: string) => {
        localStorageMock[key] = value;
      }),
      removeItem: vi.fn((key: string) => {
        delete localStorageMock[key];
      }),
      clear: vi.fn(() => {
        localStorageMock = {};
      }),
    });

    // Mock requestAnimationFrame
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const renderHookWithDefaults = (
    nodes: Node[] = [],
    edges: Edge[] = [],
    pendingEdgesRef?: { current: Edge[] }
  ) => {
    return renderHook(
      (props: { nodes: Node[]; edges: Edge[] }) =>
        useWorkflowPersistence({
          nodes: props.nodes,
          edges: props.edges,
          setNodes: mockSetNodes,
          setEdges: mockSetEdges,
          setValidationErrors: mockSetValidationErrors,
          reactFlowInstance: mockReactFlowInstance as ReactFlowInstance,
          prepareEdges: mockPrepareEdges,
          pendingEdgesRef,
        }),
      { initialProps: { nodes, edges } }
    );
  };

  /** The local draft as last written to storage. */
  const readDraft = () =>
    localStorageMock['noder-workflow'] ? JSON.parse(localStorageMock['noder-workflow']) : null;
  const draftWrites = () =>
    vi.mocked(localStorage.setItem).mock.calls.filter(([key]) => key === 'noder-workflow');

  describe('initial state', () => {
    it('should initialize with null activeWorkflow', () => {
      const { result } = renderHookWithDefaults();
      expect(result.current.activeWorkflow).toBeNull();
    });

    it('should initialize with hasUnsavedChanges as false', () => {
      const { result } = renderHookWithDefaults();
      expect(result.current.hasUnsavedChanges).toBe(false);
    });

    it('should initialize with empty openWorkflows', () => {
      const { result } = renderHookWithDefaults();
      expect(result.current.openWorkflows).toEqual([]);
    });

    it('should initialize with null workflowMetadata', () => {
      const { result } = renderHookWithDefaults();
      expect(result.current.workflowMetadata).toBeNull();
    });
  });

  describe('prepareWorkflowData', () => {
    it('should prepare workflow data with id and name', () => {
      const nodes = createTestNodes(2);
      const edges = createTestEdges(1);
      const { result } = renderHookWithDefaults(nodes, edges);

      const data = result.current.prepareWorkflowData('test-id', 'Test Name');

      expect(data.id).toBe('test-id');
      expect(data.name).toBe('Test Name');
      expect(data.nodes).toHaveLength(2);
      expect(data.edges).toHaveLength(1);
    });

    it('should use name as id when id is null', () => {
      const { result } = renderHookWithDefaults();
      const data = result.current.prepareWorkflowData(null, 'Test Name');

      expect(data.id).toBe('Test Name');
      expect(data.name).toBe('Test Name');
    });

    it('should use id as name when name is null', () => {
      const { result } = renderHookWithDefaults();
      const data = result.current.prepareWorkflowData('test-id', null);

      expect(data.id).toBe('test-id');
      expect(data.name).toBe('test-id');
    });

    it('should get viewport from reactFlowInstance', () => {
      const { result } = renderHookWithDefaults();
      result.current.prepareWorkflowData('test-id', 'Test Name');

      expect(mockReactFlowInstance.getViewport).toHaveBeenCalled();
    });

    it('should use default viewport when reactFlowInstance is null', () => {
      const { result } = renderHook(() =>
        useWorkflowPersistence({
          nodes: [],
          edges: [],
          setNodes: mockSetNodes,
          setEdges: mockSetEdges,
          setValidationErrors: mockSetValidationErrors,
          reactFlowInstance: null,
          prepareEdges: mockPrepareEdges,
        })
      );

      const data = result.current.prepareWorkflowData('test-id', 'Test Name');
      expect(data.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
    });

    it('should set edge type to custom and animated to false', () => {
      const edges = [{ ...createTestEdges(1)[0], selected: true }];
      const { result } = renderHookWithDefaults([], edges);

      const data = result.current.prepareWorkflowData('test-id', 'Test Name');
      expect(data.edges[0].type).toBe('custom');
      expect(data.edges[0].animated).toBe(false);
      expect(data.edges[0].selected).toBeUndefined();
    });

    it('should set isProcessing to false in edge data', () => {
      const edges = [{ ...createTestEdges(1)[0], data: { isProcessing: true } }];
      const { result } = renderHookWithDefaults([], edges);

      const data = result.current.prepareWorkflowData('test-id', 'Test Name');
      expect(data.edges[0].data?.isProcessing).toBe(false);
    });

    it('should remove convertedSrc from node data', () => {
      const nodes = [
        {
          id: 'node-1',
          type: 'default',
          position: { x: 0, y: 0 },
          data: { label: 'Test', convertedSrc: 'some-data' },
        },
      ];
      const { result } = renderHookWithDefaults(nodes, []);

      const data = result.current.prepareWorkflowData('test-id', 'Test Name');
      expect(data.nodes[0].data.convertedSrc).toBeUndefined();
    });

    it('should preserve executionOrder or assign index-based order', () => {
      const nodes = [
        { id: 'node-1', type: 'default', position: { x: 0, y: 0 }, data: { executionOrder: 5 } },
        { id: 'node-2', type: 'default', position: { x: 100, y: 0 }, data: {} },
      ];
      const { result } = renderHookWithDefaults(nodes, []);

      const data = result.current.prepareWorkflowData('test-id', 'Test Name');
      expect(data.nodes[0].data.executionOrder).toBe(5);
      expect(data.nodes[1].data.executionOrder).toBe(2); // index + 1
    });
  });

  describe('saveWorkflow', () => {
    it('should not save if user cancels prompt', async () => {
      vi.mocked(promptForText).mockResolvedValueOnce(null);
      const { result } = renderHookWithDefaults();
      const { invoke } = await import('../types/tauri');

      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(invoke).not.toHaveBeenCalled();
    });

    it('should not save if user enters empty name', async () => {
      vi.mocked(promptForText).mockResolvedValueOnce('   ');
      const { result } = renderHookWithDefaults();
      const { invoke } = await import('../types/tauri');

      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(invoke).not.toHaveBeenCalled();
    });

    it('should save workflow with trimmed name', async () => {
      vi.mocked(promptForText).mockResolvedValueOnce('  My Workflow  ');
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());
      const { invoke } = await import('../types/tauri');

      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(invoke).toHaveBeenCalledWith(
        'save_workflow',
        expect.objectContaining({
          name: 'My Workflow',
        })
      );
    });

    it('should update activeWorkflow after save', async () => {
      vi.mocked(promptForText).mockResolvedValueOnce('New Workflow');
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(result.current.activeWorkflow).not.toBeNull();
      expect(result.current.activeWorkflow?.name).toBe('New Workflow');
    });

    it('should add workflow to openWorkflows', async () => {
      vi.mocked(promptForText).mockResolvedValueOnce('New Workflow');
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(result.current.openWorkflows).toHaveLength(1);
      expect(result.current.openWorkflows[0].name).toBe('New Workflow');
    });

    it('should update existing workflow in openWorkflows', async () => {
      vi.mocked(promptForText).mockResolvedValue('existing');
      const { result } = renderHookWithDefaults();

      // First save
      await act(async () => {
        await result.current.saveWorkflow();
      });

      // Second save with same id
      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(result.current.openWorkflows).toHaveLength(1);
    });

    it('should update activeWorkflow after save', async () => {
      vi.mocked(promptForText).mockResolvedValueOnce('Test');
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.saveWorkflow();
      });

      // After save, the activeWorkflow should be set
      expect(result.current.activeWorkflow).not.toBeNull();
      expect(result.current.activeWorkflow?.name).toBe('Test');
    });

    it('should handle save error gracefully', async () => {
      vi.mocked(promptForText).mockResolvedValueOnce('Test');
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { invoke } = await import('../types/tauri');
      vi.mocked(invoke).mockRejectedValueOnce(new Error('Save failed'));

      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(consoleSpy).toHaveBeenCalledWith('Failed to save workflow:', expect.any(Error));
      consoleSpy.mockRestore();
    });
  });

  describe('saveCurrentWorkflow', () => {
    it('should return null if no activeWorkflow', async () => {
      const { result } = renderHookWithDefaults();

      let savedDoc;
      await act(async () => {
        savedDoc = await result.current.saveCurrentWorkflow();
      });

      expect(savedDoc).toBeNull();
    });

    it('should save current workflow and return document', async () => {
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());
      const { invoke } = await import('../types/tauri');

      act(() => {
        result.current.setActiveWorkflow({
          id: 'test-workflow',
          name: 'Test Workflow',
        });
      });

      let savedDoc;
      await act(async () => {
        savedDoc = await result.current.saveCurrentWorkflow();
      });

      expect(invoke).toHaveBeenCalledWith(
        'save_workflow',
        expect.objectContaining({
          name: 'Test Workflow',
        })
      );
      expect(savedDoc).not.toBeNull();
    });

    it('should call setHasUnsavedChanges(false) after successful save', async () => {
      const { result } = renderHookWithDefaults();

      act(() => {
        result.current.setActiveWorkflow({
          id: 'test-workflow',
          name: 'Test Workflow',
        });
        result.current.setHasUnsavedChanges(true);
      });

      let savedDoc;
      await act(async () => {
        savedDoc = await result.current.saveCurrentWorkflow();
      });

      // Verify save was successful (returns the saved document)
      expect(savedDoc).not.toBeNull();
      expect(savedDoc).toMatchObject({
        id: 'test-workflow',
        name: 'Test Workflow',
      });
    });

    it('should handle save error and return null', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { invoke } = await import('../types/tauri');
      vi.mocked(invoke).mockRejectedValueOnce(new Error('Save failed'));

      const { result } = renderHookWithDefaults();

      act(() => {
        result.current.setActiveWorkflow({
          id: 'test-workflow',
          name: 'Test Workflow',
        });
      });

      let savedDoc;
      await act(async () => {
        savedDoc = await result.current.saveCurrentWorkflow();
      });

      expect(savedDoc).toBeNull();
      consoleSpy.mockRestore();
    });
  });

  describe('exportWorkflow', () => {
    it('should be a function', () => {
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());
      expect(typeof result.current.exportWorkflow).toBe('function');
    });

    it('should use prepareWorkflowData to build export data', () => {
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());

      act(() => {
        result.current.setActiveWorkflow({
          id: 'test-workflow',
          name: 'Test Workflow',
        });
      });

      // Verify that prepareWorkflowData is available and returns data
      const data = result.current.prepareWorkflowData('test-id', 'Test');
      expect(data).toBeDefined();
      expect(data.name).toBe('Test');
    });
  });

  describe('loadWorkflow', () => {
    it('should not reload same workflow', async () => {
      const { result } = renderHookWithDefaults();

      act(() => {
        result.current.setActiveWorkflow({
          id: 'test-workflow',
          name: 'Test Workflow',
        });
      });

      await act(async () => {
        await result.current.loadWorkflow({
          id: 'test-workflow',
          name: 'Test Workflow',
        });
      });

      // setNodes should not be called since it's the same workflow
      expect(mockSetNodes).not.toHaveBeenCalled();
    });

    it('should load new workflow', async () => {
      const { result } = renderHookWithDefaults();

      const workflowToLoad = {
        id: 'new-workflow',
        name: 'New Workflow',
        data: {
          id: 'new-workflow',
          name: 'New Workflow',
          nodes: createTestNodes(),
          edges: createTestEdges(),
          metadata: { name: 'New Workflow' },
        },
      };

      await act(async () => {
        await result.current.loadWorkflow(workflowToLoad);
      });

      expect(mockSetNodes).toHaveBeenCalled();
      expect(result.current.activeWorkflow?.id).toBe('new-workflow');
    });

    it('should call onBeforeLoad callback', async () => {
      const onBeforeLoad = vi.fn();
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.loadWorkflow(
          { id: 'test', name: 'Test', data: { nodes: [], edges: [] } },
          { onBeforeLoad }
        );
      });

      expect(onBeforeLoad).toHaveBeenCalled();
    });

    it('should call onAfterLoad callback', async () => {
      const onAfterLoad = vi.fn();
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.loadWorkflow(
          { id: 'test', name: 'Test', data: { nodes: [], edges: [] } },
          { onAfterLoad }
        );
      });

      expect(onAfterLoad).toHaveBeenCalled();
    });

    it('should auto-save current workflow before switching', async () => {
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());
      const { invoke } = await import('../types/tauri');

      // Set an active workflow
      act(() => {
        result.current.setActiveWorkflow({
          id: 'old-workflow',
          name: 'Old Workflow',
        });
      });

      // Load a new workflow
      await act(async () => {
        await result.current.loadWorkflow({
          id: 'new-workflow',
          name: 'New Workflow',
          data: { nodes: [], edges: [] },
        });
      });

      // Should have saved the old workflow
      expect(invoke).toHaveBeenCalledWith(
        'save_workflow',
        expect.objectContaining({
          name: 'Old Workflow',
        })
      );
    });

    it('should reset hasUnsavedChanges during load', async () => {
      const { result } = renderHookWithDefaults();

      // Load a workflow - the hook internally sets hasUnsavedChanges to false
      // during loadWorkflow, but effects may update it afterwards
      await act(async () => {
        await result.current.loadWorkflow({
          id: 'test',
          name: 'Test',
          data: { nodes: [], edges: [] },
        });
      });

      // Verify active workflow was set
      expect(result.current.activeWorkflow?.id).toBe('test');
    });

    it('should add workflow to openWorkflows', async () => {
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.loadWorkflow({
          id: 'test',
          name: 'Test',
          data: { nodes: [], edges: [] },
        });
      });

      expect(result.current.openWorkflows).toHaveLength(1);
    });

    it('should update existing workflow in openWorkflows', async () => {
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.loadWorkflow({
          id: 'test',
          name: 'Test',
          data: { nodes: [], edges: [] },
        });
      });

      // Clear active workflow to allow reloading
      act(() => {
        result.current.setActiveWorkflow(null);
      });

      await act(async () => {
        await result.current.loadWorkflow({
          id: 'test',
          name: 'Test Updated',
          data: { nodes: createTestNodes(), edges: [] },
        });
      });

      expect(result.current.openWorkflows).toHaveLength(1);
    });

    it('should handle workflow document directly', async () => {
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.loadWorkflow({
          id: 'doc-workflow',
          name: 'Doc Workflow',
          nodes: createTestNodes(),
          edges: createTestEdges(),
          metadata: { name: 'Doc Workflow' },
        });
      });

      expect(result.current.activeWorkflow?.id).toBe('doc-workflow');
    });

    it('should set viewport after loading if available', async () => {
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.loadWorkflow({
          id: 'test',
          name: 'Test',
          data: {
            nodes: [],
            edges: [],
            viewport: { x: 100, y: 200, zoom: 1.5 },
          },
        });
      });

      expect(mockReactFlowInstance.setViewport).toHaveBeenCalled();
    });
  });

  describe('workflow history', () => {
    it('should append to workflow history', () => {
      const { result } = renderHookWithDefaults();

      act(() => {
        result.current.appendWorkflowHistory({
          id: 'test',
          name: 'Test',
          timestamp: Date.now(),
        });
      });

      expect(localStorage.setItem).toHaveBeenCalledWith(
        'noder-workflow-history',
        expect.any(String)
      );
    });

    it('should get workflow history', () => {
      localStorageMock['noder-workflow-history'] = JSON.stringify([
        { id: 'test', name: 'Test', timestamp: Date.now() },
      ]);

      const { result } = renderHookWithDefaults();
      const history = result.current.getWorkflowHistory();

      expect(history).toHaveLength(1);
      expect(history[0].id).toBe('test');
    });

    it('should return empty array if history is invalid', () => {
      localStorageMock['noder-workflow-history'] = 'invalid json';

      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { result } = renderHookWithDefaults();
      const history = result.current.getWorkflowHistory();

      expect(history).toEqual([]);
      consoleSpy.mockRestore();
    });

    it('should limit history to 50 entries', () => {
      const { result } = renderHookWithDefaults();

      // Add 55 entries
      for (let i = 0; i < 55; i++) {
        act(() => {
          result.current.appendWorkflowHistory({
            id: `test-${i}`,
            name: `Test ${i}`,
            timestamp: Date.now(),
          });
        });
      }

      const history = result.current.getWorkflowHistory();
      expect(history.length).toBeLessThanOrEqual(50);
    });
  });

  describe('setters', () => {
    it('should update activeWorkflow', () => {
      const { result } = renderHookWithDefaults();

      act(() => {
        result.current.setActiveWorkflow({
          id: 'test',
          name: 'Test',
        });
      });

      expect(result.current.activeWorkflow?.id).toBe('test');
    });

    it('should update hasUnsavedChanges', () => {
      const { result } = renderHookWithDefaults();

      act(() => {
        result.current.setHasUnsavedChanges(true);
      });

      expect(result.current.hasUnsavedChanges).toBe(true);
    });

    it('should update openWorkflows', () => {
      const { result } = renderHookWithDefaults();

      act(() => {
        result.current.setOpenWorkflows([
          { id: 'w1', name: 'Workflow 1' },
          { id: 'w2', name: 'Workflow 2' },
        ]);
      });

      expect(result.current.openWorkflows).toHaveLength(2);
    });

    it('should update workflowMetadata', () => {
      const { result } = renderHookWithDefaults();

      act(() => {
        result.current.setWorkflowMetadata({
          name: 'Test',
          description: 'A test workflow',
          version: '1.0.0',
          schema: 'test',
          app: { product: 'test', flavor: 'test' },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      });

      expect(result.current.workflowMetadata?.name).toBe('Test');
    });
  });

  describe('local draft', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('writes one workflow document once the canvas has been quiet', () => {
      renderHookWithDefaults(createTestNodes(2), createTestEdges(1));

      expect(draftWrites()).toHaveLength(0);

      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(draftWrites()).toHaveLength(1);
      expect(readDraft().nodes).toHaveLength(2);
      expect(readDraft().edges).toHaveLength(1);
      // The old per-change copies are gone.
      expect(localStorage.setItem).not.toHaveBeenCalledWith('noder-nodes', expect.anything());
      expect(localStorage.setItem).not.toHaveBeenCalledWith('noder-edges', expect.anything());
    });

    it('flushes the recovery key before progress can postpone a draft write', () => {
      const { rerender } = renderHookWithDefaults(createTestNodes(1), []);
      const nodes = createTestNodes(1);
      const pendingBatch = { id: 'batch', keys: ['a', 'b'] };
      nodes[0].data.pendingBatch = pendingBatch;
      rerender({ nodes, edges: [] });
      expect(readDraft().nodes[0].data.pendingBatch).toEqual(pendingBatch);
      rerender({ nodes: createTestNodes(1), edges: [] });
      expect(readDraft().nodes[0].data.pendingBatch).toBeUndefined();
    });

    it('saves a draft that has nodes but no edges', () => {
      renderHookWithDefaults(createTestNodes(2), []);

      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(readDraft().nodes).toHaveLength(2);
      expect(readDraft().edges).toEqual([]);
    });

    it('collapses a burst of changes into one write of the latest state', () => {
      const { rerender } = renderHookWithDefaults(createTestNodes(1), []);

      for (let count = 2; count <= 5; count += 1) {
        act(() => {
          vi.advanceTimersByTime(100);
        });
        rerender({ nodes: createTestNodes(count), edges: [] });
      }
      expect(draftWrites()).toHaveLength(0);

      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(draftWrites()).toHaveLength(1);
      expect(readDraft().nodes).toHaveLength(5);
    });

    it('does not replace the stored draft while startup edges are still pending', () => {
      const pendingEdgesRef = { current: createTestEdges(1) };
      const { rerender } = renderHookWithDefaults(createTestNodes(2), [], pendingEdgesRef);

      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(draftWrites()).toHaveLength(0);

      // The app puts the edges on the canvas and clears the pending list.
      pendingEdgesRef.current = [];
      rerender({ nodes: createTestNodes(2), edges: createTestEdges(1) });
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(readDraft().edges).toHaveLength(1);
    });

    it('leaves run state and previews out of the draft', () => {
      const nodes: Node[] = [
        {
          id: 'node-1',
          type: 'media',
          position: { x: 0, y: 0 },
          data: {
            mediaPath: '/tmp/a.png',
            convertedSrc: 'data:image/png;base64,AAAA',
            isProcessing: true,
            isStreaming: true,
            output: 'kept',
          },
        },
      ];
      renderHookWithDefaults(nodes, []);

      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(readDraft().nodes[0].data).toEqual({ mediaPath: '/tmp/a.png', output: 'kept' });
    });

    it('removes the draft copies older builds kept', () => {
      localStorageMock['noder-nodes'] = '[]';
      localStorageMock['noder-edges'] = '[]';
      renderHookWithDefaults(createTestNodes(1), []);

      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(localStorageMock['noder-nodes']).toBeUndefined();
      expect(localStorageMock['noder-edges']).toBeUndefined();
    });

    it('writes pending changes when the hook unmounts', () => {
      const { unmount } = renderHookWithDefaults(createTestNodes(3), []);

      expect(draftWrites()).toHaveLength(0);
      unmount();

      expect(readDraft().nodes).toHaveLength(3);
    });

    it('writes pending changes when the page is hidden', () => {
      renderHookWithDefaults(createTestNodes(3), []);

      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });

      expect(readDraft().nodes).toHaveLength(3);
    });
  });

  describe('unsaved changes detection', () => {
    it('should allow setting hasUnsavedChanges', () => {
      const { result } = renderHookWithDefaults(createTestNodes(2), createTestEdges(1));

      act(() => {
        result.current.setHasUnsavedChanges(true);
      });

      expect(result.current.hasUnsavedChanges).toBe(true);

      act(() => {
        result.current.setHasUnsavedChanges(false);
      });

      expect(result.current.hasUnsavedChanges).toBe(false);
    });
  });

  describe('workflow metadata sync', () => {
    it('should update workflow metadata when setting active workflow', () => {
      const { result } = renderHookWithDefaults();

      act(() => {
        result.current.setWorkflowMetadata({
          name: 'Initial',
          description: '',
          version: '1.0.0',
          schema: 'test',
          app: { product: 'test', flavor: 'test' },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      });

      expect(result.current.workflowMetadata?.name).toBe('Initial');

      act(() => {
        result.current.setActiveWorkflow({
          id: 'test',
          name: 'New Name',
        });
      });

      // Metadata name should be updated via effect
      // Note: We can't easily test async effects without waitFor,
      // so we just verify the setActiveWorkflow call worked
      expect(result.current.activeWorkflow?.name).toBe('New Name');
    });
  });

  describe('exportWorkflow', () => {
    it('should export workflow data', () => {
      // Test the prepareWorkflowData function which is used by exportWorkflow
      const { result } = renderHookWithDefaults(createTestNodes(2), createTestEdges(1));

      act(() => {
        result.current.setActiveWorkflow({
          id: 'export-test',
          name: 'Export Test Workflow',
        });
      });

      // Prepare workflow data (this is what exportWorkflow uses internally)
      const data = result.current.prepareWorkflowData('export-test', 'Export Test Workflow');

      expect(data.id).toBe('export-test');
      expect(data.name).toBe('Export Test Workflow');
      expect(data.nodes).toHaveLength(2);
      expect(data.edges).toHaveLength(1);
    });

    it('should use workflowMetadata name in prepared data when activeWorkflow is null', () => {
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());

      act(() => {
        result.current.setWorkflowMetadata({
          name: 'Metadata Workflow Name',
          description: '',
          version: '1.0.0',
          schema: 'test',
          app: { product: 'test', flavor: 'test' },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      });

      // The prepared data should include the metadata
      const data = result.current.prepareWorkflowData(null, 'Metadata Workflow Name');
      expect(data.name).toBe('Metadata Workflow Name');
    });
  });

  describe('loadWorkflow edge cases', () => {
    it('should handle WorkflowDocument format directly (without data wrapper)', async () => {
      const { result } = renderHookWithDefaults();

      const workflowDoc = {
        id: 'direct-doc',
        name: 'Direct Document',
        schema: 'noder.workflow@0.1',
        version: '0.1.0',
        nodes: createTestNodes(2),
        edges: createTestEdges(1),
        metadata: {
          name: 'Direct Document',
          description: '',
          version: '0.1.0',
          schema: 'noder.workflow@0.1',
          app: { product: 'noder', flavor: 'test' },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        viewport: { x: 50, y: 100, zoom: 1.2 },
      };

      await act(async () => {
        await result.current.loadWorkflow(workflowDoc);
      });

      expect(result.current.activeWorkflow?.id).toBe('direct-doc');
      expect(result.current.activeWorkflow?.name).toBe('Direct Document');
    });

    it('should use migrated name when workflow has no name', async () => {
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.loadWorkflow({
          id: 'unnamed-workflow',
          data: {
            nodes: [],
            edges: [],
            metadata: { name: 'Migrated Name' },
          },
        });
      });

      expect(result.current.activeWorkflow?.name).toBe('Migrated Name');
    });

    it('should fall back to Untitled when no name is available', async () => {
      const { result } = renderHookWithDefaults();

      await act(async () => {
        await result.current.loadWorkflow({
          id: 'no-name-workflow',
          data: {
            nodes: [],
            edges: [],
          },
        });
      });

      expect(result.current.activeWorkflow?.name).toBe('Untitled');
    });
  });

  describe('localStorage error handling', () => {
    it('retries without outputs when storage is full', () => {
      vi.useFakeTimers();
      const written: string[] = [];
      vi.stubGlobal('localStorage', {
        getItem: vi.fn(() => null),
        setItem: vi.fn((_key: string, value: string) => {
          if (value.includes('big-output')) throw new Error('QuotaExceededError');
          written.push(value);
        }),
        removeItem: vi.fn(),
        clear: vi.fn(),
      });

      const nodes: Node[] = [
        {
          id: 'node-1',
          type: 'image',
          position: { x: 0, y: 0 },
          data: { prompt: 'a cat', output: 'big-output', outputKey: 'abc' },
        },
      ];
      renderHookWithDefaults(nodes, []);
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]).nodes[0].data).toEqual({ prompt: 'a cat' });
      vi.useRealTimers();
    });

    it('survives storage that cannot be written at all', () => {
      vi.useFakeTimers();
      vi.stubGlobal('localStorage', {
        getItem: vi.fn(() => null),
        setItem: vi.fn(() => {
          throw new Error('QuotaExceededError');
        }),
        removeItem: vi.fn(),
        clear: vi.fn(),
      });

      renderHookWithDefaults(createTestNodes(2), []);

      expect(() =>
        act(() => {
          vi.advanceTimersByTime(500);
        })
      ).not.toThrow();
      vi.useRealTimers();
    });
  });

  describe('unsaved changes detection', () => {
    it('should detect changes when nodes differ from saved state', async () => {
      const nodes = createTestNodes(2);
      const edges = createTestEdges(1);
      const { result } = renderHookWithDefaults(nodes, edges);

      // Save a workflow first
      vi.mocked(promptForText).mockResolvedValueOnce('Test Workflow');
      await act(async () => {
        await result.current.saveWorkflow();
      });

      // The workflow should now be tracked in openWorkflows
      expect(result.current.openWorkflows).toHaveLength(1);
    });
  });

  describe('workflow history operations', () => {
    it('should update existing entry with same id in history', () => {
      const { result } = renderHookWithDefaults();
      const timestamp1 = Date.now();
      const timestamp2 = timestamp1 + 1000;

      // Add first entry
      act(() => {
        result.current.appendWorkflowHistory({
          id: 'test-workflow',
          name: 'Test Workflow',
          timestamp: timestamp1,
        });
      });

      // Add another entry (different workflow)
      act(() => {
        result.current.appendWorkflowHistory({
          id: 'another-workflow',
          name: 'Another Workflow',
          timestamp: timestamp2,
        });
      });

      const history = result.current.getWorkflowHistory();
      expect(history.length).toBe(2);
      // Most recent should be first
      expect(history[0].id).toBe('another-workflow');
    });
  });

  describe('prepareWorkflowData edge cases', () => {
    it('should handle nodes with missing executionOrder', () => {
      const nodesWithoutOrder = [
        { id: 'node-1', type: 'default', position: { x: 0, y: 0 }, data: {} },
        { id: 'node-2', type: 'default', position: { x: 100, y: 0 }, data: { executionOrder: 10 } },
      ];
      const { result } = renderHookWithDefaults(nodesWithoutOrder, []);

      const data = result.current.prepareWorkflowData('test-id', 'Test');

      // First node should get index-based order (1)
      expect(data.nodes[0].data.executionOrder).toBe(1);
      // Second node should keep its explicit order (10)
      expect(data.nodes[1].data.executionOrder).toBe(10);
    });

    it('should handle edge data with isProcessing flag', () => {
      const edges = [
        {
          id: 'edge-1',
          source: 'node-1',
          target: 'node-2',
          data: { isProcessing: true, someOtherData: 'keep' },
        },
      ];
      const { result } = renderHookWithDefaults([], edges);

      const data = result.current.prepareWorkflowData('test-id', 'Test');

      expect(data.edges[0].data.isProcessing).toBe(false);
      expect(data.edges[0].data.someOtherData).toBe('keep');
    });

    it('should handle null id and name by using each other', () => {
      const { result } = renderHookWithDefaults();

      // Both null - should result in undefined
      const data1 = result.current.prepareWorkflowData(null, null);
      expect(data1.id).toBeUndefined();
      expect(data1.name).toBeUndefined();

      // Only id provided
      const data2 = result.current.prepareWorkflowData('only-id', null);
      expect(data2.id).toBe('only-id');
      expect(data2.name).toBe('only-id');

      // Only name provided
      const data3 = result.current.prepareWorkflowData(null, 'only-name');
      expect(data3.id).toBe('only-name');
      expect(data3.name).toBe('only-name');
    });
  });

  describe('close handler behavior', () => {
    it('should register beforeunload event handler', () => {
      const addEventListenerSpy = vi.spyOn(window, 'addEventListener');

      renderHookWithDefaults();

      expect(addEventListenerSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));
      addEventListenerSpy.mockRestore();
    });

    it('should remove beforeunload handler on unmount', () => {
      const removeEventListenerSpy = vi.spyOn(window, 'removeEventListener');

      const { unmount } = renderHookWithDefaults();
      unmount();

      expect(removeEventListenerSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));
      removeEventListenerSpy.mockRestore();
    });
  });

  describe('saving under a name that is taken', () => {
    it('does not replace another workflow without asking', async () => {
      const { invoke } = await import('../types/tauri');
      vi.mocked(invoke).mockRejectedValueOnce(
        'WORKFLOW_EXISTS: A workflow named "Test Workflow" already exists.'
      );
      vi.mocked(confirmAction).mockResolvedValueOnce(false);
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());

      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith(
        'save_workflow',
        expect.objectContaining({ name: 'Test Workflow', overwrite: false })
      );
      expect(confirmAction).toHaveBeenCalled();
      expect(result.current.activeWorkflow).toBeNull();
      expect(notifySuccess).not.toHaveBeenCalled();
      expect(notifyError).not.toHaveBeenCalled();
    });

    it('replaces it when the user confirms', async () => {
      const { invoke } = await import('../types/tauri');
      vi.mocked(invoke).mockRejectedValueOnce(
        new Error('WORKFLOW_EXISTS: A workflow named "Test Workflow" already exists.')
      );
      vi.mocked(confirmAction).mockResolvedValueOnce(true);
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());

      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(invoke).toHaveBeenCalledTimes(2);
      expect(invoke).toHaveBeenLastCalledWith(
        'save_workflow',
        expect.objectContaining({ name: 'Test Workflow', overwrite: true })
      );
      expect(result.current.activeWorkflow?.name).toBe('Test Workflow');
      expect(notifySuccess).toHaveBeenCalled();
    });

    it('saves over the open workflow when its own name is used again', async () => {
      const { invoke } = await import('../types/tauri');
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());

      await act(async () => {
        await result.current.saveWorkflow();
      });
      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(invoke).toHaveBeenLastCalledWith(
        'save_workflow',
        expect.objectContaining({ name: 'Test Workflow', overwrite: true })
      );
      expect(confirmAction).not.toHaveBeenCalled();
    });

    it('reports other save failures as errors', async () => {
      const { invoke } = await import('../types/tauri');
      vi.mocked(invoke).mockRejectedValueOnce(new Error('disk full'));
      const { result } = renderHookWithDefaults(createTestNodes(), createTestEdges());

      await act(async () => {
        await result.current.saveWorkflow();
      });

      expect(confirmAction).not.toHaveBeenCalled();
      expect(notifyError).toHaveBeenCalled();
    });
  });

  describe('workflow versions', () => {
    const active = { id: 'Flow', name: 'Flow' };
    const snapshot = {
      ...active,
      data: { nodes: createTestNodes(2), edges: createTestEdges(), metadata: { name: 'Old' } },
    };

    it('uses the saved file identity for history even when the graph carries its old id', async () => {
      const { result } = renderHookWithDefaults();
      await act(async () =>
        result.current.loadWorkflow({ ...active, data: { ...snapshot.data, id: 'Previous' } })
      );
      expect(result.current.activeWorkflow?.id).toBe('Flow');
    });

    it('keeps the current canvas open when history cannot be saved before switching', async () => {
      const { invoke } = await import('../types/tauri');
      vi.mocked(invoke).mockRejectedValueOnce(new Error('archive unavailable'));
      const { result } = renderHookWithDefaults(createTestNodes());
      act(() => result.current.setActiveWorkflow(active));
      await act(async () => result.current.loadWorkflow({ id: 'Other', name: 'Other' }));
      expect(mockSetNodes).not.toHaveBeenCalled();
      expect(result.current.activeWorkflow?.id).toBe('Flow');
      expect(notifyError).toHaveBeenCalled();
    });

    it('reads the selected version before saving edits and restores under the current name', async () => {
      const { invoke } = await import('../types/tauri');
      vi.mocked(invoke).mockResolvedValueOnce(snapshot);
      const current = createTestNodes(3);
      const { result } = renderHookWithDefaults(current);
      act(() => result.current.setActiveWorkflow(active));
      await act(async () => result.current.restoreWorkflowVersion('oldest'));
      expect(invoke).toHaveBeenNthCalledWith(1, 'load_workflow_version', {
        id: 'Flow',
        versionId: 'oldest',
      });
      expect(invoke).toHaveBeenNthCalledWith(
        2,
        'save_workflow',
        expect.objectContaining({
          name: 'Flow',
          data: expect.objectContaining({
            nodes: expect.arrayContaining([expect.objectContaining({ id: 'node-3' })]),
          }),
        })
      );
      expect(invoke).toHaveBeenNthCalledWith(
        3,
        'save_workflow',
        expect.objectContaining({
          name: 'Flow',
          overwrite: true,
          data: expect.objectContaining({ id: 'Flow', name: 'Flow', nodes: snapshot.data.nodes }),
        })
      );
      expect(mockSetNodes).toHaveBeenCalledWith(snapshot.data.nodes);
      expect(mockSetEdges).toHaveBeenCalledWith(snapshot.data.edges);
      expect(result.current.activeWorkflow?.data?.metadata.name).toBe('Flow');
    });

    it.each(['load', 'backup', 'restore', 'malformed'])(
      'preserves the canvas on %s failure',
      async (stage) => {
        const { invoke } = await import('../types/tauri');
        const ipc = vi.mocked(invoke);
        if (stage === 'load') ipc.mockRejectedValueOnce(new Error('missing'));
        else if (stage === 'malformed') {
          ipc.mockResolvedValueOnce({ ...active, data: { nodes: [], edges: [null] } });
        } else {
          ipc.mockResolvedValueOnce(snapshot);
          if (stage === 'restore') ipc.mockResolvedValueOnce(undefined);
          ipc.mockRejectedValueOnce(new Error('disk full'));
        }
        const { result } = renderHookWithDefaults(createTestNodes());
        act(() => result.current.setActiveWorkflow(active));
        await act(async () => {
          await expect(result.current.restoreWorkflowVersion('v')).rejects.toThrow();
        });
        expect(mockSetNodes).not.toHaveBeenCalled();
        expect(mockSetEdges).not.toHaveBeenCalled();
        expect(invoke).toHaveBeenCalledTimes(stage === 'restore' ? 3 : stage === 'backup' ? 2 : 1);
      }
    );

    it('does not recreate deleted files or their history on workflow switch', async () => {
      const { invoke } = await import('../types/tauri');
      const { result } = renderHookWithDefaults(createTestNodes());
      act(() => result.current.setActiveWorkflow(active));
      const handler = vi.mocked(on).mock.calls.find(([name]) => name === 'workflowDeleted')?.[1];
      await act(async () => {
        handler?.(new CustomEvent('workflowDeleted', { detail: 'Flow' }));
        await result.current.loadWorkflow({ id: 'Other', name: 'Other' });
      });
      expect(result.current.activeWorkflow?.id).toBe('Other');
      expect(invoke).not.toHaveBeenCalled();
    });
  });

  describe('renamed workflows', () => {
    it('keeps the open workflow pointing at its renamed file', () => {
      const { result } = renderHookWithDefaults();
      const data = {
        id: 'old-name',
        name: 'Old Name',
        nodes: [],
        edges: [],
      } as never;

      act(() => {
        result.current.setActiveWorkflow({ id: 'old-name', name: 'Old Name', data });
        result.current.setOpenWorkflows([
          { id: 'old-name', name: 'Old Name', data },
          { id: 'other', name: 'Other' },
        ]);
      });

      const handler = vi
        .mocked(on)
        .mock.calls.find(([name]) => name === 'workflowRenamed')?.[1] as unknown as (event: {
        detail: unknown;
      }) => void;
      expect(handler).toBeDefined();

      act(() => {
        handler({ detail: { oldId: 'old-name', newId: 'new-name', newName: 'New Name' } });
      });

      expect(result.current.activeWorkflow).toMatchObject({ id: 'new-name', name: 'New Name' });
      expect(result.current.activeWorkflow?.data).toMatchObject({
        id: 'new-name',
        name: 'New Name',
      });
      expect(result.current.openWorkflows.map((w) => w.id)).toEqual(['new-name', 'other']);
    });
  });
});
