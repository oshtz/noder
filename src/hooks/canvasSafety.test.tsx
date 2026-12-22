/**
 * What is on the canvas must never be lost without the user agreeing to it.
 * The real hooks run together here, the way App wires them.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useCallback, useRef, useState } from 'react';
import type { Edge, Node } from '@xyflow/react';

vi.unmock('../utils/eventBus');
vi.mock('../utils/runtime', () => ({ isTauriRuntime: () => true }));
vi.mock('../types/tauri', () => ({ invoke: vi.fn() }));
vi.mock('@xyflow/react', async (original) => ({
  ...(await original<typeof import('@xyflow/react')>()),
  useUpdateNodeInternals: () => () => {},
}));
const windowApi = vi.hoisted(() => ({
  close: vi.fn(async () => {}),
  requestClose: undefined as undefined | ((event: { preventDefault: () => void }) => Promise<void>),
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    close: windowApi.close,
    onCloseRequested: async (handler: typeof windowApi.requestClose) => {
      windowApi.requestClose = handler;
      return () => {};
    },
  }),
}));
vi.mock('../utils/appFeedback', () => ({
  chooseAction: vi.fn(),
  confirmAction: vi.fn(),
  notifyError: vi.fn(),
  notifyInfo: vi.fn(),
  notifySuccess: vi.fn(),
  promptForText: vi.fn(),
}));

import { invoke } from '../types/tauri';
import { chooseAction, confirmAction, notifyError, promptForText } from '../utils/appFeedback';
import { emit } from '../utils/eventBus';
import { LOCAL_WORKFLOW_KEY } from '../utils/workflowSchema';
import { workflowTemplates } from '../utils/workflowTemplates';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { useNodeOperations } from './useNodeOperations';
import { useUndoRedo } from './useUndoRedo';
import { useWelcomeHandlers } from './useWelcomeHandlers';
import {
  ACTIVE_WORKFLOW_KEY,
  WORKFLOW_DELETED_EVENT,
  useWorkflowPersistence,
  type Workflow,
} from './useWorkflowPersistence';

const noop = () => {};
const node = (id: string, extra: Partial<Node> = {}): Node => ({
  id,
  type: 'text',
  position: { x: 0, y: 0 },
  data: { prompt: id, executionOrder: 1 },
  ...extra,
});
const workflow = (id: string, nodes: Node[] = [node(`${id}-node`)], edges: Edge[] = []) =>
  ({ id, name: id, data: { nodes, edges } }) as unknown as Workflow;

const disk = new Map<string, Workflow>();
let failSaves = false;
const savedIds = (id: string) =>
  (disk.get(id)?.data?.nodes as Node[] | undefined)?.map((entry) => entry.id);

/** Persistence, templates, undo and shortcuts on one canvas. */
function useCanvas(initialNodes: Node[] = [], initialEdges: Edge[] = []) {
  const [nodes, setNodes] = useState<Node[]>(initialNodes);
  const [edges, setEdges] = useState<Edge[]>(initialEdges);
  const snapshot = useRef<((force?: boolean) => void) | null>(null);
  const clear = useRef<(() => void) | null>(null);
  const onCanvasReplaced = useCallback(() => clear.current?.(), []);

  const persistence = useWorkflowPersistence({
    nodes,
    edges,
    setNodes,
    setEdges,
    setValidationErrors: noop,
    reactFlowInstance: null,
    prepareEdges: (raw) => raw,
    onCanvasReplaced,
  });
  const operations = useNodeOperations({
    nodes,
    edges,
    setNodes,
    setEdges,
    selectedNodeId: null,
    setSelectedNodeId: noop,
    setHelperLines: noop,
    takeSnapshotRef: snapshot,
    showWelcome: false,
    setShowWelcome: noop,
    setWelcomePinned: noop,
  } as unknown as Parameters<typeof useNodeOperations>[0]);
  const history = useUndoRedo({ nodes, edges, setNodes, setEdges });
  snapshot.current = history.takeSnapshot;
  clear.current = history.clearHistory;
  const shortcuts = useKeyboardShortcuts({
    nodes,
    edges,
    setNodes: (update) => {
      snapshot.current?.(true);
      setNodes(update);
    },
    setEdges: (update) => {
      snapshot.current?.(true);
      setEdges(update);
    },
    handleRemoveNode: operations.handleRemoveNode,
  });
  const welcome = useWelcomeHandlers({
    setShowWelcome: noop,
    setWelcomePinned: noop,
    setHideEmptyHint: noop,
    setSidebarOpen: noop,
    setNodes,
    setEdges,
    loadWorkflow: persistence.loadWorkflow,
    releaseCanvas: persistence.releaseCanvas,
    startDraft: persistence.startDraft,
    handleRemoveNode: async () => {},
    reactFlowInstance: null,
    openNodeSelectorAt: noop,
  });
  return { nodes, edges, setNodes, setEdges, persistence, operations, history, shortcuts, welcome };
}

const renderCanvas = (nodes?: Node[], edges?: Edge[]) =>
  renderHook(() => useCanvas(nodes, edges)).result;
const settle = (ms = 80) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
const open = async (canvas: ReturnType<typeof renderCanvas>, target: Workflow) => {
  let opened: boolean | undefined;
  await act(async () => {
    opened = await canvas.current.persistence.loadWorkflow(target);
  });
  return opened;
};
const loadTemplate = async (canvas: ReturnType<typeof renderCanvas>, index = 0) => {
  await act(async () => {
    await canvas.current.welcome.handleLoadTemplate(workflowTemplates[index]);
  });
  await settle();
};
const ids = (canvas: ReturnType<typeof renderCanvas>) => canvas.current.nodes.map((n) => n.id);

beforeEach(() => {
  localStorage.clear();
  disk.clear();
  failSaves = false;
  windowApi.requestClose = undefined;
  vi.mocked(invoke).mockImplementation((async (command: string, args: never) => {
    const { name, data, id } = args as unknown as { name: string; data: never; id: string };
    if (command === 'save_workflow') {
      if (failSaves) throw new Error('disk full');
      disk.set(name, JSON.parse(JSON.stringify({ id: name, name, data })));
      return undefined;
    }
    if (command === 'load_workflow') {
      if (!disk.has(id)) throw new Error('not found');
      return disk.get(id);
    }
    return undefined;
  }) as unknown as typeof invoke);
});

describe('opening something over a saved workflow', () => {
  it('saves the workflow, then keeps a template apart from it', async () => {
    const canvas = renderCanvas();
    await open(canvas, workflow('A', [node('mine')]));
    act(() => canvas.current.setNodes((nodes) => [...nodes, node('unsaved-edit')]));

    await loadTemplate(canvas);
    expect(savedIds('A')).toEqual(['mine', 'unsaved-edit']);
    expect(canvas.current.persistence.activeWorkflow).toBeNull();

    // This used to write the template into A.
    await open(canvas, workflow('B'));
    expect(savedIds('A')).toEqual(['mine', 'unsaved-edit']);
    expect(ids(canvas)).toEqual(['B-node']);
  });

  it('keeps the canvas when the workflow cannot be saved', async () => {
    const canvas = renderCanvas();
    await open(canvas, workflow('A', [node('mine')]));
    failSaves = true;

    await loadTemplate(canvas);
    expect(ids(canvas)).toEqual(['mine']);
    expect(await open(canvas, workflow('B'))).toBe(false);
    expect(ids(canvas)).toEqual(['mine']);
    expect(notifyError).toHaveBeenCalledTimes(2);
  });

  it('does not let undo bring back nodes of another workflow', async () => {
    const canvas = renderCanvas();
    await open(canvas, workflow('A', [node('mine')]));
    act(() => void canvas.current.operations.handleAddNode('text'));
    expect(canvas.current.history.canUndo).toBe(true);

    await open(canvas, workflow('B'));
    expect(canvas.current.history.canUndo).toBe(false);
  });
});

describe('opening something over an unsaved canvas', () => {
  it('stays on the canvas when the user cancels', async () => {
    vi.mocked(chooseAction).mockResolvedValue(null);
    const canvas = renderCanvas([node('draft')]);

    expect(await open(canvas, workflow('B'))).toBe(false);
    await loadTemplate(canvas);
    expect(ids(canvas)).toEqual(['draft']);
    expect(chooseAction).toHaveBeenCalledTimes(2);
  });

  it('saves it first when asked to', async () => {
    vi.mocked(chooseAction).mockResolvedValue('confirm');
    vi.mocked(promptForText).mockResolvedValue('Rescued');
    const canvas = renderCanvas([node('draft')]);

    expect(await open(canvas, workflow('B'))).toBe(true);
    expect(savedIds('Rescued')).toEqual(['draft']);
    expect(ids(canvas)).toEqual(['B-node']);
  });

  it('stays on the canvas when naming it is cancelled', async () => {
    vi.mocked(chooseAction).mockResolvedValue('confirm');
    vi.mocked(promptForText).mockResolvedValue(null);
    const canvas = renderCanvas([node('draft')]);

    expect(await open(canvas, workflow('B'))).toBe(false);
    expect(ids(canvas)).toEqual(['draft']);
  });

  it('creates no file when a new workflow is cancelled', async () => {
    vi.mocked(chooseAction).mockResolvedValue(null);
    const canvas = renderCanvas([node('draft')]);

    await act(async () => {
      await canvas.current.welcome.handleCreateWorkflowFromWelcome('New');
    });
    expect(disk.size).toBe(0);
    expect(ids(canvas)).toEqual(['draft']);
  });

  it('does not ask about an empty canvas or an untouched template', async () => {
    const canvas = renderCanvas();
    await loadTemplate(canvas, 0);
    await loadTemplate(canvas, 1);
    expect(chooseAction).not.toHaveBeenCalled();
  });

  it('asks once a template was edited, moved or rewired', async () => {
    vi.mocked(chooseAction).mockResolvedValue(null);
    const edits: ((canvas: ReturnType<typeof renderCanvas>) => void)[] = [
      (canvas) =>
        canvas.current.setNodes((nodes) =>
          nodes.map((n, i) => (i ? n : { ...n, data: { ...n.data, prompt: 'mine' } }))
        ),
      (canvas) =>
        canvas.current.setNodes((nodes) =>
          nodes.map((n, i) => (i ? n : { ...n, position: { x: 999, y: 999 } }))
        ),
      (canvas) => canvas.current.setEdges((edges) => edges.slice(1)),
    ];
    for (const edit of edits) {
      vi.mocked(chooseAction).mockClear();
      const canvas = renderCanvas();
      await loadTemplate(canvas);
      act(() => edit(canvas));
      expect(await open(canvas, workflow('B'))).toBe(false);
      expect(chooseAction).toHaveBeenCalledTimes(1);
    }
  });

  it('does not ask about a workflow the user just deleted', async () => {
    const canvas = renderCanvas();
    await open(canvas, workflow('A'));
    act(() => emit(WORKFLOW_DELETED_EVENT, 'A'));
    expect(await open(canvas, workflow('B'))).toBe(true);
    expect(chooseAction).not.toHaveBeenCalled();
    expect(disk.has('A')).toBe(false);
  });
});

describe('importing a workflow file', () => {
  it('opens it with its settings as a new draft, not as the open workflow', async () => {
    const canvas = renderCanvas();
    await open(canvas, workflow('A', [node('mine')]));

    await act(async () => {
      // An export of A itself: it must not take over A's file.
      await canvas.current.persistence.importWorkflow({
        id: 'A',
        name: 'A',
        nodes: [node('imported', { data: { prompt: 'a red fox', model: 'm' } })],
        edges: [],
      });
    });
    expect(canvas.current.nodes[0].data).toMatchObject({ prompt: 'a red fox', model: 'm' });
    expect(canvas.current.persistence.activeWorkflow).toBeNull();
    expect(savedIds('A')).toEqual(['mine']);
  });

  it('leaves behind the requests that were running for whoever exported it', async () => {
    const canvas = renderCanvas();
    const pendingJobs = { k: { provider: 'fal', id: 'theirs', startedAt: Date.now() } };
    await act(async () => {
      await canvas.current.persistence.importWorkflow({
        nodes: [node('imported', { data: { prompt: 'x', pendingJobs } })],
        edges: [],
      });
    });
    expect(canvas.current.nodes[0].data.pendingJobs).toBeUndefined();
  });

  it('refuses a file that is not a workflow', async () => {
    const canvas = renderCanvas([node('draft')]);
    for (const raw of [null, 42, {}, { nodes: 'no' }]) {
      await act(async () => {
        expect(await canvas.current.persistence.importWorkflow(raw)).toBe(false);
      });
    }
    expect(ids(canvas)).toEqual(['draft']);
  });
});

describe('after a restart', () => {
  const restart = async (draft: Node[], link: object | null = { id: 'A' }) => {
    if (link) localStorage.setItem(ACTIVE_WORKFLOW_KEY, JSON.stringify(link));
    const canvas = renderCanvas(draft);
    // Once to reopen the workflow, once for the comparison with its file.
    await settle(20);
    await settle(350);
    return canvas;
  };

  it('remembers which workflow is open', async () => {
    const canvas = renderCanvas();
    await open(canvas, workflow('A'));
    await settle(500);
    expect(JSON.parse(localStorage.getItem(ACTIVE_WORKFLOW_KEY) as string)).toEqual({ id: 'A' });

    await loadTemplate(canvas);
    await settle(500);
    expect(localStorage.getItem(ACTIVE_WORKFLOW_KEY)).toBeNull();
    expect(localStorage.getItem(LOCAL_WORKFLOW_KEY)).toContain(canvas.current.nodes[0].id);
  });

  it('continues that workflow, unchanged when the draft matches the file', async () => {
    disk.set('A', {
      ...workflow('A'),
      // Written by the backend with its keys in another order.
      data: {
        edges: [],
        nodes: [
          {
            type: 'text',
            position: { y: 0, x: 0 },
            id: 'mine',
            data: { prompt: 'mine', executionOrder: 1 },
          },
        ],
        viewport: { x: 5, y: 5, zoom: 2 },
      } as never,
    });
    const canvas = await restart([node('mine')]);
    expect(canvas.current.persistence.activeWorkflow?.id).toBe('A');
    expect(canvas.current.persistence.hasUnsavedChanges).toBe(false);
  });

  it('keeps edits the file does not have and saves them on the way out', async () => {
    disk.set('A', workflow('A', [node('mine')]));
    const canvas = await restart([node('mine'), node('newer')]);
    expect(ids(canvas)).toEqual(['mine', 'newer']);
    expect(canvas.current.persistence.hasUnsavedChanges).toBe(true);

    await open(canvas, workflow('B'));
    expect(savedIds('A')).toEqual(['mine', 'newer']);
    expect(chooseAction).not.toHaveBeenCalled();
  });

  it('takes results from the file when the draft had no room for them', async () => {
    disk.set(
      'A',
      workflow('A', [node('mine', { data: { prompt: 'old', output: 'img', outputKey: 'k' } })])
    );
    const canvas = await restart([node('mine', { data: { prompt: 'new' } })], {
      id: 'A',
      withoutOutputs: true,
    });
    expect(canvas.current.nodes[0].data).toEqual({ prompt: 'new', output: 'img', outputKey: 'k' });
  });

  it('still knows a request that was sent right before the app closed', async () => {
    const canvas = renderCanvas([node('a')]);
    await settle(500);
    const pendingJobs = { k: { provider: 'fal', id: 'job', startedAt: Date.now() } };
    act(() => canvas.current.setNodes((all) => all.map((n) => ({ ...n, data: { pendingJobs } }))));
    // Without waiting for the usual delay before the draft is written.
    const draft = JSON.parse(localStorage.getItem(LOCAL_WORKFLOW_KEY) as string);
    expect(draft.nodes[0].data.pendingJobs).toEqual(pendingJobs);
  });

  it('keeps the canvas as a draft when the workflow is gone', async () => {
    const canvas = await restart([node('mine')]);
    expect(ids(canvas)).toEqual(['mine']);
    expect(canvas.current.persistence.activeWorkflow).toBeNull();
  });
});

describe('closing the window', () => {
  const requestClose = async () => {
    await act(async () => {
      await windowApi.requestClose?.({ preventDefault: noop });
    });
  };

  it('asks before closing when the workflow cannot be saved', async () => {
    const canvas = renderCanvas();
    await settle();
    await open(canvas, workflow('A'));
    failSaves = true;

    vi.mocked(confirmAction).mockResolvedValue(false);
    await requestClose();
    expect(windowApi.close).not.toHaveBeenCalled();

    vi.mocked(confirmAction).mockResolvedValue(true);
    await requestClose();
    expect(confirmAction).toHaveBeenCalledTimes(2);
    expect(windowApi.close).toHaveBeenCalledTimes(1);
  });

  it('saves and closes without asking otherwise', async () => {
    const canvas = renderCanvas();
    await settle();
    await open(canvas, workflow('A', [node('mine')]));
    await requestClose();
    expect(savedIds('A')).toEqual(['mine']);
    expect(confirmAction).not.toHaveBeenCalled();
    expect(windowApi.close).toHaveBeenCalledTimes(1);
  });

  it('tells the user when the Save button fails', async () => {
    const canvas = renderCanvas();
    await open(canvas, workflow('A'));
    failSaves = true;
    await act(async () => {
      await canvas.current.persistence.saveOpenWorkflow();
    });
    expect(notifyError).toHaveBeenCalledWith(expect.stringContaining('Could not save "A"'));
  });
});

describe('undo', () => {
  const undo = async (canvas: ReturnType<typeof renderCanvas>) => {
    act(() => void canvas.current.history.undo());
    // Snapshots are ignored for a moment after an undo.
    await settle();
  };

  it('takes back adding, duplicating, pasting and deleting one step at a time', async () => {
    const canvas = renderCanvas([node('a', { selected: true })]);
    const counts = [1];
    const step = async (action: () => void) => {
      act(action);
      await settle(5);
      counts.push(canvas.current.nodes.length);
    };
    await step(() => void canvas.current.operations.handleAddNode('text'));
    await step(() => canvas.current.shortcuts.duplicateSelectedNodes());
    act(() => canvas.current.shortcuts.copySelectedNodes());
    await step(() => canvas.current.shortcuts.pasteNodes());
    await step(() => canvas.current.shortcuts.deleteSelectedNodes());
    expect(counts).toEqual([1, 2, 3, 4, 3]);

    for (const expected of [4, 3, 2, 1]) {
      await undo(canvas);
      expect(canvas.current.nodes).toHaveLength(expected);
    }
    expect(canvas.current.history.canUndo).toBe(false);
  });

  it('records a change made right after an undo', async () => {
    const canvas = renderCanvas([node('a')]);
    act(() => void canvas.current.operations.handleAddNode('text'));
    await undo(canvas);
    act(() => void canvas.current.operations.handleAddNode('image'));
    expect(canvas.current.nodes).toHaveLength(2);
    expect(canvas.current.history.canRedo).toBe(false);

    await undo(canvas);
    expect(ids(canvas)).toEqual(['a']);
  });

  it('restores each state exactly after undo, redo and more edits', async () => {
    const canvas = renderCanvas([node('a')]);
    const add = async (id: string) => {
      act(() => canvas.current.history.takeSnapshot(true));
      act(() => canvas.current.setNodes((nodes) => [...nodes, node(id)]));
      await settle(5);
    };
    await add('b');
    await add('c');
    await undo(canvas);
    await undo(canvas);
    act(() => void canvas.current.history.redo());
    await settle();
    expect(ids(canvas)).toEqual(['a', 'b']);
    await add('d');
    await add('e');
    for (const expected of [['a', 'b', 'd'], ['a', 'b'], ['a']]) {
      await undo(canvas);
      expect(ids(canvas)).toEqual(expected);
    }
  });

  it('uploads a deleted media file again when undo brings its node back', async () => {
    const media = node('m', {
      type: 'media',
      data: { mediaPath: '/a.png', replicateFileId: 'f', replicateUrl: 'https://gone' },
    });
    const canvas = renderCanvas([media, node('a')]);
    await act(async () => {
      await canvas.current.operations.handleRemoveNode('m');
    });
    await undo(canvas);
    expect(canvas.current.nodes.find((n) => n.id === 'm')?.data).toEqual({ mediaPath: '/a.png' });
  });
});

describe('copying a group', () => {
  const group = [
    node('g', { type: 'group', selected: true, position: { x: 100, y: 100 } }),
    node('in-1', { parentId: 'g', position: { x: 10, y: 20 } }),
    node('in-2', { parentId: 'g', position: { x: 30, y: 40 } }),
  ];
  const inside: Edge[] = [{ id: 'e', source: 'in-1', target: 'in-2' }];

  it.each(['duplicate', 'paste'])('%s puts copies of its nodes in the new group', async (how) => {
    const canvas = renderCanvas(group, inside);
    if (how === 'duplicate') act(() => canvas.current.shortcuts.duplicateSelectedNodes());
    else {
      act(() => canvas.current.shortcuts.copySelectedNodes());
      act(() => canvas.current.shortcuts.pasteNodes());
    }

    const copies = canvas.current.nodes.filter((n) => !group.some((source) => source.id === n.id));
    const copy = copies.find((n) => n.type === 'group') as Node;
    const children = copies.filter((n) => n.type !== 'group');
    expect(children).toHaveLength(2);
    expect(children.every((child) => child.parentId === copy.id)).toBe(true);
    expect(children.map((child) => child.position)).toEqual([
      { x: 10, y: 20 },
      { x: 30, y: 40 },
    ]);
    expect(copy.position.x).toBeGreaterThan(100);
    expect(canvas.current.nodes.filter((n) => n.parentId === 'g')).toHaveLength(2);

    const added = canvas.current.edges.filter((edge) => edge.id !== 'e');
    expect(added).toHaveLength(1);
    expect(children.map((child) => child.id)).toEqual([added[0].source, added[0].target]);
  });

  it('leaves the copy of a single grouped node in its group', () => {
    const canvas = renderCanvas([
      { ...group[0], selected: false },
      { ...group[1], selected: true },
    ]);
    act(() => canvas.current.shortcuts.duplicateSelectedNodes());
    const copy = canvas.current.nodes.find((n) => n.selected) as Node;
    expect(copy.parentId).toBe('g');
    expect(copy.position).toEqual({ x: 60, y: 70 });
  });
});
