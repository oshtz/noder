/**
 * App-level tests: a node's edits must reach the app's single node state.
 *
 * These render the whole App with the real event bus (test-setup mocks it for
 * unit tests) and check what a user would see: what they type stays, is saved,
 * can be undone, is reachable in the inspector, and is what a run sends.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, waitFor, act, within } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { ReactFlowProvider } from '@xyflow/react';

vi.unmock('./utils/eventBus');
// Render as the browser build (no desktop window, file system or database).
// Runs need the desktop runtime, so the run test switches it on afterwards.
const runtime = vi.hoisted(() => ({ isDesktop: false }));
vi.mock('./utils/runtime', () => ({ isTauriRuntime: () => runtime.isDesktop }));
// Desktop APIs the app reaches for once the runtime is "desktop".
vi.mock('@tauri-apps/api', () => ({
  event: { listen: vi.fn(async () => () => {}) },
}));
// The home screen's animated background needs WebGL.
vi.mock('./components/FaultyTerminal', () => ({ default: () => null }));

import App from './App';
import { LOCAL_WORKFLOW_KEY, buildWorkflowDocument } from './utils/workflowSchema';
import { useSettingsStore } from './stores/useSettingsStore';
import { workflowTemplates } from './utils/workflowTemplates';

const MODEL = 'openai/gpt-4o-mini';

const seedWorkflow = (): void => {
  const doc = buildWorkflowDocument({
    name: 'App state test',
    nodes: [
      {
        id: 'text-1',
        type: 'text',
        position: { x: 0, y: 0 },
        style: { width: 320, height: 240 },
        data: { title: 'Text', prompt: '', model: MODEL },
      },
      {
        id: 'text-2',
        type: 'text',
        position: { x: 500, y: 0 },
        style: { width: 320, height: 240 },
        data: { title: 'Text', prompt: '', model: MODEL },
      },
    ] as never,
    edges: [],
  });
  localStorage.setItem(LOCAL_WORKFLOW_KEY, JSON.stringify(doc));
};

const storedNodeData = (id: string): Record<string, unknown> | undefined => {
  const doc = JSON.parse(localStorage.getItem(LOCAL_WORKFLOW_KEY) || '{}');
  return doc.nodes?.find((node: { id: string }) => node.id === id)?.data;
};

const renderApp = async () => {
  const utils = render(
    <ReactFlowProvider>
      <App />
    </ReactFlowProvider>
  );
  await waitFor(() => {
    expect(utils.container.querySelectorAll('.react-flow__node-text textarea').length).toBe(2);
  });
  return utils;
};

const nodeElement = (container: HTMLElement, id: string): HTMLElement =>
  container.querySelector(`.react-flow__node[data-id="${id}"]`) as HTMLElement;

const promptOf = (container: HTMLElement, id: string): HTMLTextAreaElement =>
  nodeElement(container, id).querySelector('textarea') as HTMLTextAreaElement;

const selectNode = async (container: HTMLElement, id: string): Promise<void> => {
  await act(async () => {
    fireEvent.click(nodeElement(container, id));
  });
};

/** Let the debounced local draft be written. */
const waitForDraft = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
  });
};

/** A server-sent-events response like OpenRouter's streaming chat completions. */
const streamingResponse = (chunks: string[]): Response => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((text) => {
        const payload = JSON.stringify({ choices: [{ delta: { content: text } }] });
        controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
      });
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

// Finding buttons by role is slow in a fully rendered app; those tests get more time.
describe('App: node edits live in app state', () => {
  beforeEach(() => {
    runtime.isDesktop = false;
    localStorage.clear();
    seedWorkflow();
    useSettingsStore.setState({ openRouterApiKey: '' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps a typed prompt when something else on the canvas changes, and saves it', async () => {
    const { container } = await renderApp();

    fireEvent.change(promptOf(container, 'text-1'), {
      target: { value: 'a red fox in the snow' },
    });
    expect(promptOf(container, 'text-1').value).toBe('a red fox in the snow');

    // Selecting another node re-renders every node from app state.
    await selectNode(container, 'text-2');
    fireEvent.change(promptOf(container, 'text-2'), { target: { value: 'second prompt' } });

    expect(promptOf(container, 'text-1').value).toBe('a red fox in the snow');
    expect(promptOf(container, 'text-2').value).toBe('second prompt');

    await waitForDraft();
    expect(storedNodeData('text-1')?.prompt).toBe('a red fox in the snow');
    expect(storedNodeData('text-2')?.prompt).toBe('second prompt');
  });

  it('shows the selected node’s settings in the inspector and applies edits made there', async () => {
    const { container } = await renderApp();

    expect(container.ownerDocument.querySelector('.inspector-settings-slot')).toBeNull();

    await selectNode(container, 'text-1');

    const slot = await waitFor(() => {
      const found = container.ownerDocument.querySelector('.inspector-settings-slot');
      expect(found).not.toBeNull();
      expect(found?.querySelector('.schema-field')).not.toBeNull();
      return found as HTMLElement;
    });

    const systemPrompt = within(slot)
      .getByText('System Prompt (optional)')
      .closest('.schema-field')
      ?.querySelector('textarea') as HTMLTextAreaElement;
    expect(systemPrompt).toBeTruthy();

    fireEvent.change(systemPrompt, { target: { value: 'Answer in one sentence.' } });

    // The form shows app state, so the value is still there after a re-render.
    await selectNode(container, 'text-1');
    const again = within(
      container.ownerDocument.querySelector('.inspector-settings-slot') as HTMLElement
    )
      .getByText('System Prompt (optional)')
      .closest('.schema-field')
      ?.querySelector('textarea') as HTMLTextAreaElement;
    expect(again.value).toBe('Answer in one sentence.');

    await waitForDraft();
    expect(storedNodeData('text-1')?.systemPrompt).toBe('Answer in one sentence.');
    // Only the inspected node changed.
    expect(storedNodeData('text-2')?.systemPrompt).not.toBe('Answer in one sentence.');
  });

  it('shows the settings of whichever node is selected', async () => {
    const { container } = await renderApp();
    fireEvent.change(promptOf(container, 'text-1'), { target: { value: 'first' } });
    fireEvent.change(promptOf(container, 'text-2'), { target: { value: 'second' } });

    const inspectorPrompt = (): string => {
      const slot = container.ownerDocument.querySelector('.inspector-settings-slot') as HTMLElement;
      const field = within(slot).getByText('Prompt').closest('.schema-field');
      return (field?.querySelector('textarea') as HTMLTextAreaElement).value;
    };

    await selectNode(container, 'text-1');
    await waitFor(() => expect(inspectorPrompt()).toBe('first'));

    await selectNode(container, 'text-2');
    await waitFor(() => expect(inspectorPrompt()).toBe('second'));
  });

  it('undoes a typed prompt', async () => {
    const { container } = await renderApp();

    fireEvent.change(promptOf(container, 'text-1'), { target: { value: 'typed text' } });
    expect(promptOf(container, 'text-1').value).toBe('typed text');

    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'z', code: 'KeyZ', ctrlKey: true, metaKey: true });
    });

    await waitFor(() => expect(promptOf(container, 'text-1').value).toBe(''));
  });

  it('restores a saved prompt only after confirmation and saves the current edits first', async () => {
    // React Flow measures the canvas zoom again when restored handles mount.
    vi.stubGlobal(
      'DOMMatrixReadOnly',
      class {
        m22 = 1;
      }
    );
    const { container } = await renderApp();
    const saved = JSON.parse(localStorage.getItem(LOCAL_WORKFLOW_KEY)!);
    const name = 'Storyboard';
    const workflow = (prompt: string) => ({
      id: name,
      name,
      data: {
        ...saved,
        id: name,
        name,
        metadata: { ...saved.metadata, name },
        nodes: saved.nodes.map((node: { data: object }) => ({
          ...node,
          data: { ...node.data, prompt },
        })),
      },
    });
    const writes: string[] = [];
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'list_workflows') return [workflow('current')];
      if (command === 'load_workflow') return workflow('current');
      if (command === 'list_workflow_versions') {
        return [{ versionId: 'v1', savedAt: Date.now(), nodeCount: 2, edgeCount: 0 }];
      }
      if (command === 'load_workflow_version') return workflow('earlier');
      if (command === 'save_workflow') {
        writes.push((args as { data: typeof saved }).data.nodes[0].data.prompt);
      }
    });
    runtime.isDesktop = true;
    const app = within(document.body);
    try {
      fireEvent.click(app.getByRole('button', { name: 'Open saved workflows' }));
      fireEvent.click(await app.findByText(name));
      // The seeded canvas was never saved.
      fireEvent.click(await app.findByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(promptOf(container, 'text-1').value).toBe('current'));
      fireEvent.change(promptOf(container, 'text-1'), { target: { value: 'unsaved' } });
      fireEvent.click(app.getByRole('button', { name: 'Version history' }));
      fireEvent.click(await app.findByRole('button', { name: /Restore version from/ }));
      expect(writes).toEqual([]);
      fireEvent.click(app.getByRole('button', { name: 'Confirm restore' }));
      await waitFor(() =>
        expect(app.queryByRole('dialog', { name: 'Version history' })).toBeNull()
      );
      expect(writes).toEqual(['unsaved', 'earlier']);
      expect(promptOf(container, 'text-1').value).toBe('earlier');
      await waitForDraft();
      expect(storedNodeData('text-1')?.prompt).toBe('earlier');
    } finally {
      vi.mocked(invoke).mockReset();
    }
  }, 20_000);

  it('asks before a template replaces an unsaved canvas, but not between untouched templates', async () => {
    // React Flow measures the canvas zoom again when new handles mount.
    vi.stubGlobal(
      'DOMMatrixReadOnly',
      class {
        m22 = 1;
      }
    );
    const { container } = await renderApp();
    const app = within(document.body);
    const nodeIds = () =>
      Array.from(container.querySelectorAll('.react-flow__node')).map((el) =>
        el.getAttribute('data-id')
      );
    const templates = workflowTemplates.filter((template) => !template.inputs?.length).slice(0, 2);
    const pickTemplate = async (template: (typeof templates)[number]) => {
      fireEvent.click(app.getByRole('button', { name: 'Go to home screen' }));
      fireEvent.click(await app.findByText(template.name));
    };

    await pickTemplate(templates[0]);
    fireEvent.click(await app.findByRole('button', { name: 'Cancel' }));
    expect(nodeIds()).toEqual(['text-1', 'text-2']);

    fireEvent.click(await app.findByText(templates[0].name));
    fireEvent.click(await app.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(nodeIds()).toHaveLength(templates[0].nodes.length));
    await waitForDraft();

    const before = nodeIds();
    await pickTemplate(templates[1]);
    await waitFor(() => expect(nodeIds()).not.toEqual(before));
    expect(app.queryByText('Unsaved Canvas')).toBeNull();
  }, 20_000);

  it('runs a node with the prompt that was typed and shows the result', async () => {
    useSettingsStore.setState({ openRouterApiKey: 'test-key' });
    const fetchMock = vi.fn(async () => streamingResponse(['Hello', ' from', ' the model']));
    vi.stubGlobal('fetch', fetchMock);

    const { container } = await renderApp();
    const prompt = promptOf(container, 'text-1');

    fireEvent.change(prompt, { target: { value: 'say hello' } });
    runtime.isDesktop = true;
    // Tab submits the prompt.
    await act(async () => {
      fireEvent.keyDown(promptOf(container, 'text-1'), { key: 'Tab', code: 'Tab' });
    });

    const dialog = await within(container).findByRole('dialog', { name: 'Run node' });
    expect(dialog).toHaveTextContent('1 generation');
    expect(dialog).toHaveTextContent('OpenRouter');
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toContain('openrouter.ai');
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe(MODEL);
    expect(body.messages[body.messages.length - 1]).toEqual({
      role: 'user',
      content: 'say hello',
    });

    await waitFor(() => {
      expect(nodeElement(container, 'text-1').textContent).toContain('Hello from the model');
    });
    // The other node was not part of this run.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(nodeElement(container, 'text-2').textContent).not.toContain('Hello from the model');

    await waitForDraft();
    expect(storedNodeData('text-1')?.output).toBe('Hello from the model');
  });
});
