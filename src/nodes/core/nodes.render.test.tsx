/**
 * Each node type renders from plain node data and writes edits through
 * `updateNodeData` instead of changing its `data` prop.
 */

import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configure, render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '../../utils/eventBus';
import { useInspectorStore } from '../../stores/useInspectorStore';
import { useMediaPreviewStore } from '../../stores/useMediaPreviewStore';
import TextNode from './TextNode';
import ImageNode from './ImageNode';
import ComfyUINode, { createNode as createComfyNode } from './ComfyUINode';
import VideoNode from './VideoNode';
import AudioNode from './AudioNode';
import UpscalerNode from './UpscalerNode';
import MediaNode from './MediaNode';
import ChipNode from './ChipNode';
import ListNode, { createNode as createListNode } from './ListNode';
import ElementNode, { createNode as createElementNode } from './ElementNode';
import MediaToolNode, { TOOL_TYPES, createToolNode } from './MediaToolNode';
import { clearLocalMediaCache } from '../../hooks/useLocalMediaSrc';
import { getNodeSchema } from '../nodeSchemas';

// Under a full-suite run the workers are busy and the default 1 s wait of findBy/waitFor
// is not always enough; give asynchronous assertions more room.
configure({ asyncUtilTimeout: 4000 });

const wrap = (children: ReactNode) => <ReactFlowProvider>{children}</ReactFlowProvider>;

const dataUpdates = (): Array<{ nodeId: string; updates: Record<string, unknown> }> =>
  vi
    .mocked(emit)
    .mock.calls.filter(([name]) => name === 'nodeDataUpdated')
    .map(([, detail]) => detail as { nodeId: string; updates: Record<string, unknown> });

const frozen = <T extends Record<string, unknown>>(data: T): T => Object.freeze(data);

beforeEach(() => {
  vi.mocked(emit).mockClear();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
  useInspectorStore.setState({ nodeId: null, slot: null });
  useMediaPreviewStore.setState({ previews: {} });
});

describe('generation nodes', () => {
  const cases = [
    { name: 'text', Component: TextNode, model: 'openai/gpt-4o-mini' },
    { name: 'image', Component: ImageNode, model: 'fal-ai/flux/dev' },
    { name: 'video', Component: VideoNode, model: 'lightricks/ltx-2-fast' },
    { name: 'audio', Component: AudioNode, model: 'google/lyria-2' },
  ] as const;

  it.each(cases)(
    '$name: typing a prompt updates app state, not the prop',
    ({ Component, model }) => {
      // Frozen data: any write to the prop would throw.
      const data = frozen({ title: 'Node', model, prompt: '', output: null, status: 'idle' });
      render(wrap(<Component id="n1" data={data as never} selected={false} />));

      fireEvent.change(screen.getByLabelText('Enter your prompt'), {
        target: { value: 'a quiet harbor' },
      });

      expect(dataUpdates()).toEqual([
        { nodeId: 'n1', updates: { prompt: 'a quiet harbor' }, history: true },
      ]);
    }
  );

  it.each(cases)('$name: shows the prompt and run state from node data', ({ Component, model }) => {
    const { rerender } = render(
      wrap(
        <Component
          id="n1"
          data={frozen({ title: 'Node', model, prompt: 'from state', output: null }) as never}
        />
      )
    );
    expect(screen.getByLabelText<HTMLTextAreaElement>('Enter your prompt').value).toBe(
      'from state'
    );

    rerender(
      wrap(
        <Component
          id="n1"
          data={
            frozen({
              title: 'Node',
              model,
              prompt: 'from state',
              output: null,
              error: 'No prompt provided',
            }) as never
          }
        />
      )
    );
    expect(screen.getByRole('alert')).toHaveTextContent('No prompt provided');
  });

  it.each(cases)('$name: submitting asks the app to run the node', ({ Component, model }) => {
    const data = frozen({ title: 'Node', model, prompt: 'go', output: null });
    render(wrap(<Component id="n1" data={data as never} />));

    fireEvent.click(screen.getByRole('button', { name: 'Submit prompt' }));

    expect(emit).toHaveBeenCalledWith('runNode', { nodeId: 'n1' });
    // The node itself never calls a provider.
    expect(invoke).not.toHaveBeenCalledWith('replicate_create_prediction', expect.anything());
  });

  it('renders its settings into the inspector when it is the inspected node', () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    useInspectorStore.setState({ nodeId: 'n1', slot });

    const data = frozen({ title: 'Text', model: 'openai/gpt-4o-mini', prompt: '', output: null });
    render(wrap(<TextNode id="n1" data={data as never} selected />));

    expect(slot.querySelector('.schema-form')).not.toBeNull();
    expect(slot).toHaveTextContent('System Prompt (optional)');
    expect(slot).toHaveTextContent('Generate Text');
    slot.remove();
  });

  it('upscaler renders its output and run state from node data', () => {
    const { rerender } = render(
      wrap(
        <UpscalerNode
          id="u1"
          data={frozen({ title: 'Upscaler', model: 'm/up', output: null, status: 'idle' }) as never}
        />
      )
    );
    expect(screen.getByText('Connect an image to upscale')).toBeInTheDocument();

    rerender(
      wrap(
        <UpscalerNode
          id="u1"
          data={frozen({ title: 'Upscaler', model: 'm/up', output: 'https://cdn/up.png' }) as never}
        />
      )
    );
    expect(screen.getByAltText('Upscaled preview')).toHaveAttribute('src', 'https://cdn/up.png');
  });
});

describe('results shown from their saved copy', () => {
  const url = 'https://replicate.delivery/xezq/out.mp4';
  const copy = '/Users/someone/Downloads/noder/noder-video-1.mp4';
  const srcOf = (path: string): string => `data:file;base64,${btoa(path)}`;

  beforeEach(() => {
    clearLocalMediaCache();
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      if (command !== 'read_file_as_base64') return undefined;
      const path = (args as { filePath: string }).filePath;
      if (path.startsWith('/gone/')) throw new Error('No such file');
      return srcOf(path);
    });
  });

  it('a video node plays the saved copy, not the expiring URL', async () => {
    const data = frozen({
      title: 'Video',
      model: 'prunaai/p-video',
      output: url,
      outputFiles: { [url]: copy },
    });
    const { container } = render(wrap(<VideoNode id="v1" data={data as never} />));

    await waitFor(() =>
      expect(container.querySelector('video.node-preview-video')).toHaveAttribute(
        'src',
        srcOf(copy)
      )
    );
  });

  it('an image node uses the URL when the saved copy is gone', async () => {
    const image = 'https://replicate.delivery/xezq/out.png';
    const data = frozen({
      title: 'Image',
      model: 'prunaai/p-image',
      output: image,
      outputFiles: { [image]: '/gone/out.png' },
    });
    const { container } = render(wrap(<ImageNode id="i1" data={data as never} />));

    await waitFor(() => expect(container.querySelector(`img[src="${image}"]`)).not.toBeNull());
  });

  it('a list of videos shows a still of each clip in the strip', async () => {
    const urls = ['https://replicate.delivery/a.mp4', 'https://replicate.delivery/b.mp4'];
    const data = frozen({
      title: 'Video',
      model: 'prunaai/p-video',
      output: urls[0],
      outputs: urls,
      outputIsList: true,
      outputFiles: { [urls[0] as string]: '/dl/a.mp4', [urls[1] as string]: '/dl/b.mp4' },
    });
    render(wrap(<VideoNode id="v1" data={data as never} />));

    const strip = screen.getByRole('group', { name: 'Results of the list' });
    await waitFor(() =>
      expect(
        Array.from(strip.querySelectorAll('video.video-frame')).map((v) => v.getAttribute('src'))
      ).toEqual([srcOf('/dl/a.mp4'), srcOf('/dl/b.mp4')])
    );
  });
});

describe('ChipNode', () => {
  it('writes typed content to app state', () => {
    const data = frozen({ title: 'Chip', content: '', chipId: 'STYLE', handles: [] });
    const { container } = render(wrap(<ChipNode id="chip-1" data={data as never} />));
    const input = container.querySelector('.chip-input') as HTMLDivElement;

    input.innerText = 'noir';
    fireEvent.input(input);

    expect(dataUpdates()).toEqual([
      { nodeId: 'chip-1', updates: { content: 'noir' }, history: true },
    ]);
  });

  it('shows content that changed in app state', () => {
    const { container, rerender } = render(
      wrap(
        <ChipNode
          id="chip-1"
          data={frozen({ title: 'Chip', content: 'a', chipId: 'S' }) as never}
        />
      )
    );
    const input = container.querySelector('.chip-input') as HTMLDivElement;
    expect(input.innerText).toBe('a');

    rerender(
      wrap(
        <ChipNode
          id="chip-1"
          data={frozen({ title: 'Chip', content: 'b', chipId: 'S' }) as never}
        />
      )
    );
    expect(input.innerText).toBe('b');
  });
});

describe('MediaNode', () => {
  it('shows a URL directly and publishes it as the node’s preview', async () => {
    const data = frozen({
      title: 'Media',
      mediaPath: 'https://site/pic.png',
      mediaType: 'image',
      autoUpload: 'false',
    });
    render(wrap(<MediaNode id="m1" data={data as never} />));

    await waitFor(() =>
      expect(screen.getByAltText('Uploaded media')).toHaveAttribute('src', 'https://site/pic.png')
    );
    expect(useMediaPreviewStore.getState().previews.m1).toBe('https://site/pic.png');
    expect(invoke).not.toHaveBeenCalledWith('read_file_as_base64', expect.anything());
  });

  it('loads a local file for display without putting the data URL in node data', async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) =>
      command === 'read_file_as_base64' ? 'data:image/png;base64,AAAA' : undefined
    );
    const data = frozen({
      title: 'Media',
      mediaPath: '/Users/someone/pic.png',
      mediaType: 'image',
      autoUpload: 'false',
    });
    const { unmount } = render(wrap(<MediaNode id="m1" data={data as never} />));

    await waitFor(() =>
      expect(screen.getByAltText('Uploaded media')).toHaveAttribute(
        'src',
        'data:image/png;base64,AAAA'
      )
    );
    expect(invoke).toHaveBeenCalledWith('read_file_as_base64', {
      filePath: '/Users/someone/pic.png',
    });
    expect(useMediaPreviewStore.getState().previews.m1).toBe('data:image/png;base64,AAAA');
    expect(dataUpdates()).toEqual([]);

    unmount();
    expect(useMediaPreviewStore.getState().previews.m1).toBeUndefined();
  });
});

// =============================================================================
// List, Element and the local media tools
// =============================================================================

/** A canvas on which something is wired into `targetId`. */
const wrapConnected = (targetId: string, children: ReactNode) => (
  <ReactFlowProvider
    initialEdges={[
      { id: 'e1', source: 'upstream', sourceHandle: 'out', target: targetId, targetHandle: 'in' },
    ]}
  >
    {children}
  </ReactFlowProvider>
);

/** The inspector showing node `nodeId`; returns the element its settings render into. */
const openInspector = (nodeId: string): HTMLDivElement => {
  const slot = document.createElement('div');
  document.body.appendChild(slot);
  useInspectorStore.setState({ nodeId, slot });
  return slot;
};

const readCalls = (): string[] =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command === 'read_file_as_base64')
    .map(([, args]) => (args as { filePath: string }).filePath);

const pickFiles = (input: HTMLElement, files: File[]): void => {
  fireEvent.change(input, { target: { files } });
};

const imageFile = (name: string): File => new File(['x'], name, { type: 'image/png' });

describe('ListNode', () => {
  const baseData = { title: 'List', items: '', mode: 'auto', maxItems: 8, template: '' };

  it('typing items writes them to app state, not the prop', () => {
    render(wrap(<ListNode id="l1" data={frozen({ ...baseData })} />));

    fireEvent.change(screen.getByLabelText('List items, one per line'), {
      target: { value: 'a red kite\na blue kite' },
    });

    expect(dataUpdates()).toEqual([
      { nodeId: 'l1', updates: { items: 'a red kite\na blue kite' }, history: true },
    ]);
  });

  it('shows the items held in node data', () => {
    render(wrap(<ListNode id="l1" data={frozen({ ...baseData, items: 'one\ntwo' })} />));

    expect(screen.getByLabelText<HTMLTextAreaElement>('List items, one per line').value).toBe(
      'one\ntwo'
    );
  });

  it.each([
    ['nothing typed', '', '0 items'],
    ['one line', 'a red kite', '1 item'],
    ['bullets and blank lines', '- a red kite\n\n- a blue kite\n', '2 items'],
    ['a JSON array', '["a red kite", "a blue kite", "a green kite"]', '3 items'],
  ])('counts the items a run would make: %s', (_label, items, expected) => {
    const { container } = render(wrap(<ListNode id="l1" data={frozen({ ...baseData, items })} />));

    expect(container.querySelector('.plain-node-hint')?.textContent).toBe(expected);
  });

  it('counts with the split mode the node is set to', () => {
    const items = 'a kite\nover the sea\n\na dog\non the beach';
    const { container, rerender } = render(
      wrap(<ListNode id="l1" data={frozen({ ...baseData, items, mode: 'paragraphs' })} />)
    );
    expect(container.querySelector('.plain-node-hint')?.textContent).toBe('2 items');

    rerender(wrap(<ListNode id="l1" data={frozen({ ...baseData, items, mode: 'lines' })} />));
    expect(container.querySelector('.plain-node-hint')?.textContent).toBe('4 items');
  });

  it('says when the list is cut at the maximum', () => {
    const { container } = render(
      wrap(<ListNode id="l1" data={frozen({ ...baseData, items: 'a\nb\nc', maxItems: 2 })} />)
    );

    expect(container.querySelector('.plain-node-hint')?.textContent).toBe(
      '2 items (the maximum is 2)'
    );
  });

  it('uses the default maximum of 8 when node data has none', () => {
    const items = Array.from({ length: 10 }, (_, index) => `item ${index + 1}`).join('\n');
    const { container } = render(
      wrap(<ListNode id="l1" data={frozen({ title: 'List', items })} />)
    );

    expect(container.querySelector('.plain-node-hint')?.textContent).toBe(
      '8 items (the maximum is 8)'
    );
  });

  // Suspected source bug: the hint compares with and prints the raw `maxItems`, not the
  // limit that is applied (clampListItems: default 8 when not positive, never above 24).
  it('names the limit that is really applied when the stored maximum is out of range', () => {
    const lines = (count: number): string =>
      Array.from({ length: count }, (_, index) => `item ${index + 1}`).join('\n');

    // Clearing the "Maximum items" field stores 0; a run then uses the default of 8.
    const cleared = render(
      wrap(<ListNode id="l1" data={frozen({ ...baseData, items: lines(10), maxItems: 0 })} />)
    );
    expect(cleared.container.querySelector('.plain-node-hint')?.textContent).toBe(
      '8 items (the maximum is 8)'
    );
    cleared.unmount();

    // 30 is stored as typed; a run stops at 24.
    const tooHigh = render(
      wrap(<ListNode id="l1" data={frozen({ ...baseData, items: lines(30), maxItems: 30 })} />)
    );
    expect(tooHigh.container.querySelector('.plain-node-hint')?.textContent).toBe(
      '24 items (the maximum is 24)'
    );
  });

  describe('with text connected', () => {
    it('explains that the text is split at run time, and hides the typed items', () => {
      render(
        wrapConnected('l1', <ListNode id="l1" data={frozen({ ...baseData, items: 'typed' })} />)
      );

      expect(screen.queryByLabelText('List items, one per line')).toBeNull();
      expect(screen.queryByRole('list', { name: 'List items' })).toBeNull();
      expect(
        screen.getByText(
          'The connected text is split into items when the workflow runs. Nodes after this one run once per item.'
        )
      ).toBeInTheDocument();
    });

    it('shows the items the last run made of the connected text', () => {
      const data = frozen({
        ...baseData,
        resolvedItems: ['Wide shot of the harbor', 'Close-up of the rope', 'The boat leaves'],
      });
      render(wrapConnected('l1', <ListNode id="l1" data={data} />));

      expect(screen.getByText('3 items from the connected text')).toBeInTheDocument();
      const list = screen.getByRole('list', { name: 'List items' });
      expect(
        within(list)
          .getAllByRole('listitem')
          .map((item) => item.textContent)
      ).toEqual(['Wide shot of the harbor', 'Close-up of the rope', 'The boat leaves']);
      expect(screen.queryByLabelText('List items, one per line')).toBeNull();
    });

    it('ignores resolved items that are not text', () => {
      const data = frozen({ ...baseData, resolvedItems: ['kept', 7, null, { text: 'no' }] });
      render(wrapConnected('l1', <ListNode id="l1" data={data} />));

      const list = screen.getByRole('list', { name: 'List items' });
      expect(
        within(list)
          .getAllByRole('listitem')
          .map((item) => item.textContent)
      ).toEqual(['kept']);
    });

    // Suspected source bug (wording): a single resolved item reads "1 items from the connected text".
    it('uses the singular for one resolved item', () => {
      const data = frozen({ ...baseData, resolvedItems: ['only one'] });
      render(wrapConnected('l1', <ListNode id="l1" data={data} />));

      expect(screen.getByText('1 item from the connected text')).toBeInTheDocument();
    });

    it('a connection to another node does not count', () => {
      render(wrapConnected('someone-else', <ListNode id="l1" data={frozen({ ...baseData })} />));

      expect(screen.getByLabelText('List items, one per line')).toBeInTheDocument();
    });
  });

  it('items left over from an earlier connection are not shown once it is disconnected', () => {
    const data = frozen({ ...baseData, items: 'typed', resolvedItems: ['from a text node'] });
    render(wrap(<ListNode id="l1" data={data} />));

    expect(screen.queryByText('from a text node')).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>('List items, one per line').value).toBe(
      'typed'
    );
  });

  it('shows a run error from node data', () => {
    const error = 'List: add items, one per line, or connect a text node.';
    render(wrap(<ListNode id="l1" data={frozen({ ...baseData, error })} />));

    expect(screen.getByRole('alert')).toHaveTextContent(error);
  });

  describe('settings', () => {
    it('are only rendered while the node is the inspected one', () => {
      const slot = openInspector('other-node');
      render(wrap(<ListNode id="l1" data={frozen({ ...baseData })} selected />));

      expect(slot).toBeEmptyDOMElement();
      slot.remove();
    });

    it('changing a setting writes only that field', () => {
      const slot = openInspector('l1');
      render(wrap(<ListNode id="l1" data={frozen({ ...baseData, items: 'a\nb' })} selected />));

      expect(within(slot).getByRole('group', { name: 'List Settings' })).toBeInTheDocument();
      expect((slot.querySelector('#list-mode') as HTMLSelectElement).value).toBe('auto');

      fireEvent.change(slot.querySelector('#list-mode') as HTMLSelectElement, {
        target: { value: 'paragraphs' },
      });
      fireEvent.change(slot.querySelector('#list-maxItems') as HTMLInputElement, {
        target: { value: '12' },
      });
      fireEvent.change(slot.querySelector('#list-template') as HTMLInputElement, {
        target: { value: 'Cinematic still, {item}' },
      });

      expect(dataUpdates()).toEqual([
        { nodeId: 'l1', updates: { mode: 'paragraphs' }, history: true },
        { nodeId: 'l1', updates: { maxItems: 12 }, history: true },
        { nodeId: 'l1', updates: { template: 'Cinematic still, {item}' }, history: true },
      ]);
      slot.remove();
    });
  });

  it('a new list node starts empty, in auto mode, capped at 8 items', () => {
    const onRemove = vi.fn();
    const node = createListNode({ id: 'l9', handleRemoveNode: onRemove, position: { x: 4, y: 2 } });

    expect(node.id).toBe('l9');
    expect(node.type).toBe('list');
    expect(node.position).toEqual({ x: 4, y: 2 });
    expect(node.data).toEqual({
      title: 'List',
      onRemove,
      handles: getNodeSchema('list')?.handles,
      items: '',
      mode: 'auto',
      maxItems: 8,
      template: '',
    });
    expect(node.data.handles.map((handle) => [handle.id, handle.type, handle.dataType])).toEqual([
      ['in', 'target', 'text'],
      ['out', 'source', 'text'],
    ]);
    expect(createListNode({ id: 'l10' }).position).toEqual({ x: 0, y: 0 });
  });
});

describe('ElementNode', () => {
  const baseData = { title: 'Element', name: '', description: '', images: [] as string[] };

  beforeEach(() => {
    clearLocalMediaCache();
  });

  it('typing a name and a description writes them to app state, not the prop', () => {
    render(wrap(<ElementNode id="el1" data={frozen({ ...baseData })} />));

    fireEvent.change(screen.getByLabelText('Element name'), { target: { value: 'Mara' } });
    fireEvent.change(screen.getByLabelText('Element description'), {
      target: { value: 'short silver hair, green raincoat' },
    });

    expect(dataUpdates()).toEqual([
      { nodeId: 'el1', updates: { name: 'Mara' }, history: true },
      {
        nodeId: 'el1',
        updates: { description: 'short silver hair, green raincoat' },
        history: true,
      },
    ]);
  });

  it('shows the name and description held in node data', () => {
    const data = frozen({ ...baseData, name: 'Mara', description: 'green raincoat' });
    render(wrap(<ElementNode id="el1" data={data} />));

    expect(screen.getByLabelText<HTMLInputElement>('Element name').value).toBe('Mara');
    expect(screen.getByLabelText<HTMLTextAreaElement>('Element description').value).toBe(
      'green raincoat'
    );
  });

  it('shows reference images: URLs directly, local files read from disk', async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) =>
      command === 'read_file_as_base64' ? 'data:image/png;base64,LOCAL' : undefined
    );
    const data = frozen({
      ...baseData,
      images: ['https://cdn/mara-front.png', '/Users/someone/noder/mara-side.png'],
    });
    render(wrap(<ElementNode id="el1" data={data} />));

    await waitFor(() =>
      expect(screen.getAllByAltText('Reference').map((img) => img.getAttribute('src'))).toEqual([
        'https://cdn/mara-front.png',
        'data:image/png;base64,LOCAL',
      ])
    );
    expect(readCalls()).toEqual(['/Users/someone/noder/mara-side.png']);
    // Showing an image never writes to node data.
    expect(dataUpdates()).toEqual([]);
  });

  it('removing a reference image writes the remaining ones', () => {
    const data = frozen({
      ...baseData,
      images: ['https://cdn/a.png', 'https://cdn/b.png', 'https://cdn/c.png'],
    });
    render(wrap(<ElementNode id="el1" data={data} />));

    fireEvent.click(
      screen.getAllByRole('button', { name: 'Remove reference image' })[1] as HTMLElement
    );

    expect(dataUpdates()).toEqual([
      {
        nodeId: 'el1',
        updates: { images: ['https://cdn/a.png', 'https://cdn/c.png'] },
        history: true,
      },
    ]);
  });

  it('the add button opens the file picker', () => {
    render(wrap(<ElementNode id="el1" data={frozen({ ...baseData })} />));
    const input = screen.getByLabelText<HTMLInputElement>('Select reference images');
    const click = vi.spyOn(input, 'click').mockImplementation(() => {});

    fireEvent.click(screen.getByRole('button', { name: 'Add reference image' }));

    expect(click).toHaveBeenCalledTimes(1);
    expect(input).toHaveAttribute('accept', 'image/*');
    expect(input.multiple).toBe(true);
  });

  it('picked images are saved and added after the existing ones', async () => {
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) =>
      command === 'save_uploaded_file'
        ? `/uploads/${(args as { filename: string }).filename}`
        : undefined
    );
    const data = frozen({ ...baseData, images: ['https://cdn/a.png'] });
    render(wrap(<ElementNode id="el1" data={data} />));

    pickFiles(screen.getByLabelText('Select reference images'), [
      imageFile('front.png'),
      imageFile('side.png'),
    ]);

    await waitFor(() =>
      expect(dataUpdates()).toEqual([
        {
          nodeId: 'el1',
          updates: { images: ['https://cdn/a.png', '/uploads/front.png', '/uploads/side.png'] },
          history: true,
        },
      ])
    );
    expect(
      vi
        .mocked(invoke)
        .mock.calls.filter(([command]) => command === 'save_uploaded_file')
        .map(([, args]) => args)
    ).toEqual([
      { filename: 'front.png', data: 'data:image/png;base64,eA==' },
      { filename: 'side.png', data: 'data:image/png;base64,eA==' },
    ]);
  });

  it('files that are not images are ignored', async () => {
    render(wrap(<ElementNode id="el1" data={frozen({ ...baseData })} />));

    pickFiles(screen.getByLabelText('Select reference images'), [
      new File(['x'], 'notes.txt', { type: 'text/plain' }),
      new File(['x'], 'clip.mp4', { type: 'video/mp4' }),
    ]);
    await Promise.resolve();

    expect(invoke).not.toHaveBeenCalledWith('save_uploaded_file', expect.anything());
    expect(dataUpdates()).toEqual([]);
  });

  it('holds at most six reference images', async () => {
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) =>
      command === 'save_uploaded_file'
        ? `/uploads/${(args as { filename: string }).filename}`
        : undefined
    );
    const existing = ['1', '2', '3', '4', '5'].map((n) => `https://cdn/${n}.png`);
    render(wrap(<ElementNode id="el1" data={frozen({ ...baseData, images: existing })} />));

    pickFiles(screen.getByLabelText('Select reference images'), [
      imageFile('six.png'),
      imageFile('seven.png'),
      imageFile('eight.png'),
    ]);

    await waitFor(() =>
      expect(dataUpdates()).toEqual([
        { nodeId: 'el1', updates: { images: [...existing, '/uploads/six.png'] }, history: true },
      ])
    );
    expect(invoke).not.toHaveBeenCalledWith(
      'save_uploaded_file',
      expect.objectContaining({ filename: 'seven.png' })
    );
  });

  it('offers no add button once it holds six images', () => {
    const six = ['1', '2', '3', '4', '5', '6'].map((n) => `https://cdn/${n}.png`);
    const { rerender } = render(
      wrap(<ElementNode id="el1" data={frozen({ ...baseData, images: six })} />)
    );
    expect(screen.queryByRole('button', { name: 'Add reference image' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Remove reference image' })).toHaveLength(6);

    rerender(wrap(<ElementNode id="el1" data={frozen({ ...baseData, images: six.slice(1) })} />));
    expect(screen.getByRole('button', { name: 'Add reference image' })).toBeInTheDocument();
  });

  it('says why an image could not be added, and adds nothing', async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'save_uploaded_file') throw new Error('Disk full');
      return undefined;
    });
    render(wrap(<ElementNode id="el1" data={frozen({ ...baseData })} />));

    pickFiles(screen.getByLabelText('Select reference images'), [imageFile('front.png')]);

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Could not add the image: Disk full')
    );
    expect(dataUpdates()).toEqual([]);
  });

  it('a later successful pick clears the earlier failure', async () => {
    let fail = true;
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command !== 'save_uploaded_file') return undefined;
      if (fail) throw new Error('Disk full');
      return '/uploads/front.png';
    });
    render(wrap(<ElementNode id="el1" data={frozen({ ...baseData })} />));
    const input = screen.getByLabelText('Select reference images');

    pickFiles(input, [imageFile('front.png')]);
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    fail = false;
    pickFiles(input, [imageFile('front.png')]);

    await waitFor(() =>
      expect(dataUpdates()).toEqual([
        { nodeId: 'el1', updates: { images: ['/uploads/front.png'] }, history: true },
      ])
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // Suspected source bug: each pick appends to the images it saw when it started, so a
  // second pick made while the first is still saving writes a list without the first image.
  it('keeps both images when a second pick is made while the first is still saving', async () => {
    const pending: Record<string, (path: string) => void> = {};
    vi.mocked(invoke).mockImplementation((command: string, args?: unknown) =>
      command === 'save_uploaded_file'
        ? new Promise((resolve) => {
            pending[(args as { filename: string }).filename] = resolve as (path: string) => void;
          })
        : Promise.resolve(undefined)
    );
    const { rerender } = render(wrap(<ElementNode id="el1" data={frozen({ ...baseData })} />));
    const input = screen.getByLabelText('Select reference images');

    pickFiles(input, [imageFile('a.png')]);
    pickFiles(input, [imageFile('b.png')]);
    await waitFor(() => expect(Object.keys(pending)).toEqual(['a.png', 'b.png']));

    await act(async () => pending['a.png']?.('/uploads/a.png'));
    // App state now holds the first image.
    rerender(
      wrap(<ElementNode id="el1" data={frozen({ ...baseData, images: ['/uploads/a.png'] })} />)
    );
    await act(async () => pending['b.png']?.('/uploads/b.png'));

    expect(dataUpdates().map((update) => update.updates)).toEqual([
      { images: ['/uploads/a.png'] },
      { images: ['/uploads/a.png', '/uploads/b.png'] },
    ]);
  });

  it('a run error from node data is shown before an upload error', () => {
    const error = 'Element: add a name, a description or a reference image.';
    render(wrap(<ElementNode id="el1" data={frozen({ ...baseData, error })} />));

    expect(screen.getByRole('alert')).toHaveTextContent(error);
  });

  it('entries of `images` that are not paths are neither shown nor written back', () => {
    const data = frozen({
      ...baseData,
      images: ['https://cdn/a.png', '', null, 'https://cdn/b.png'],
    });
    render(wrap(<ElementNode id="el1" data={data} />));
    expect(screen.getAllByAltText('Reference')).toHaveLength(2);

    fireEvent.click(
      screen.getAllByRole('button', { name: 'Remove reference image' })[0] as HTMLElement
    );

    expect(dataUpdates()).toEqual([
      { nodeId: 'el1', updates: { images: ['https://cdn/b.png'] }, history: true },
    ]);
  });

  it('settings in the inspector edit the same fields', () => {
    const slot = openInspector('el1');
    render(wrap(<ElementNode id="el1" data={frozen({ ...baseData, name: 'Mara' })} selected />));

    expect(within(slot).getByRole('group', { name: 'Element Settings' })).toBeInTheDocument();
    expect((slot.querySelector('#element-name') as HTMLInputElement).value).toBe('Mara');

    fireEvent.change(slot.querySelector('#element-description') as HTMLTextAreaElement, {
      target: { value: 'green raincoat' },
    });

    expect(dataUpdates()).toEqual([
      { nodeId: 'el1', updates: { description: 'green raincoat' }, history: true },
    ]);
    slot.remove();
  });

  it('a new element node starts with no name, description or images', () => {
    const onRemove = vi.fn();
    const node = createElementNode({ id: 'el9', handleRemoveNode: onRemove });

    expect(node.type).toBe('element');
    expect(node.position).toEqual({ x: 0, y: 0 });
    expect(node.data).toEqual({
      title: 'Element',
      onRemove,
      handles: getNodeSchema('element')?.handles,
      name: '',
      description: '',
      images: [],
    });
    expect(node.data.handles.map((handle) => [handle.id, handle.type, handle.dataType])).toEqual([
      ['in', 'target', 'image'],
      ['out', 'source', 'image'],
    ]);
  });
});

describe('MediaToolNode', () => {
  const tools = [
    {
      type: 'extract-frame',
      title: 'Extract Frame',
      description: 'Take the first or last frame of a clip as an image, to continue from it.',
    },
    {
      type: 'join-clips',
      title: 'Join Clips',
      description: 'Join clips into one video, in the order they are connected top to bottom.',
    },
    {
      type: 'add-audio',
      title: 'Add Audio',
      description: 'Put a voiceover or music track on a video.',
    },
    { type: 'trim-clip', title: 'Trim Clip', description: 'Keep part of a clip.' },
  ] as const;

  beforeEach(() => {
    clearLocalMediaCache();
  });

  const readsFiles = (): void => {
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) =>
      command === 'read_file_as_base64'
        ? `data:file;base64,${btoa((args as { filePath: string }).filePath)}`
        : undefined
    );
  };
  const srcOf = (path: string): string => `data:file;base64,${btoa(path)}`;

  it('one component serves the four tool types', () => {
    expect(TOOL_TYPES).toEqual(['extract-frame', 'join-clips', 'add-audio', 'trim-clip']);
  });

  it.each(tools)(
    '$type: says what the tool does until it has a result',
    ({ type, description }) => {
      render(wrap(<MediaToolNode id="t1" type={type} data={frozen({ output: null })} />));

      expect(screen.getByText(description)).toBeInTheDocument();
      expect(screen.queryByRole('img')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(invoke).not.toHaveBeenCalled();
    }
  );

  it('an unknown or missing type behaves as Extract Frame', () => {
    const { unmount } = render(
      wrap(<MediaToolNode id="t1" type="not-a-tool" data={frozen({ output: null })} />)
    );
    expect(screen.getByText(tools[0].description)).toBeInTheDocument();
    unmount();

    render(wrap(<MediaToolNode id="t1" data={frozen({ output: null })} />));
    expect(screen.getByText(tools[0].description)).toBeInTheDocument();
  });

  it('shows "Working..." while the node runs', () => {
    const data = frozen({ output: null, isProcessing: true });
    render(wrap(<MediaToolNode id="t1" type="join-clips" data={data} />));

    expect(screen.getByText('Working...')).toBeInTheDocument();
    expect(screen.queryByText(tools[1].description)).toBeNull();
  });

  it('Extract Frame shows the frame it wrote, read from disk', async () => {
    readsFiles();
    const path = '/Users/someone/Downloads/noder/frame.png';
    const { container } = render(
      wrap(<MediaToolNode id="t1" type="extract-frame" data={frozen({ output: path })} />)
    );

    expect(screen.getByText('Loading result...')).toBeInTheDocument();

    await waitFor(() =>
      expect(screen.getByAltText('Extract Frame result')).toHaveAttribute('src', srcOf(path))
    );
    expect(readCalls()).toEqual([path]);
    expect(container.querySelector('video')).toBeNull();
    expect(screen.queryByText('Loading result...')).toBeNull();
    // The data URL is for display only.
    expect(dataUpdates()).toEqual([]);
  });

  it.each(tools.slice(1))('$type shows its result as a video', async ({ type, title }) => {
    readsFiles();
    const path = '/Users/someone/Downloads/noder/result.mp4';
    const { container } = render(
      wrap(<MediaToolNode id="t1" type={type} data={frozen({ output: path })} />)
    );

    await waitFor(() =>
      expect(screen.getByLabelText(`${title} result`)).toHaveAttribute('src', srcOf(path))
    );
    const video = screen.getByLabelText(`${title} result`);
    expect(video.tagName).toBe('VIDEO');
    expect(video).toHaveAttribute('controls');
    expect(container.querySelector('img')).toBeNull();
  });

  it('says so when the result file is gone', async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'read_file_as_base64') throw new Error('No such file');
      return undefined;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const data = frozen({ output: '/deleted/result.mp4' });
    render(wrap(<MediaToolNode id="t1" type="trim-clip" data={data} />));

    await waitFor(() =>
      expect(
        screen.getByText('The result file is no longer on disk. Run the node again.')
      ).toBeInTheDocument()
    );
    vi.mocked(console.warn).mockRestore();
  });

  it('explains how to fix a missing ffmpeg instead of showing the raw error', () => {
    const data = frozen({ output: null, error: 'FFMPEG_NOT_FOUND: no ffmpeg binary on PATH' });
    render(wrap(<MediaToolNode id="t1" type="join-clips" data={data} />));

    expect(screen.getByRole('alert').textContent).toBe(
      'ffmpeg was not found on this computer. Install it (ffmpeg.org) or set its path in Settings, then run again.'
    );
  });

  it('shows any other error as it is', () => {
    const data = frozen({ output: null, error: 'Join Clips: connect at least two clips.' });
    render(wrap(<MediaToolNode id="t1" type="join-clips" data={data} />));

    expect(screen.getByRole('alert').textContent).toBe('Join Clips: connect at least two clips.');
  });

  describe('a result per list item', () => {
    const outputs = ['/out/clip-1.mp4', '/out/clip-2.mp4', '/out/clip-3.mp4'] as const;
    const listData = { output: outputs[0], outputs, outputIsList: true };

    it('shows the first item and lets the others be looked at without changing node data', async () => {
      readsFiles();
      render(wrap(<MediaToolNode id="t1" type="trim-clip" data={frozen({ ...listData })} />));

      const strip = screen.getByRole('group', { name: 'Results of the list' });
      expect(strip.querySelector('.output-strip-label')?.textContent).toBe('1 of 3');
      expect(within(strip).getAllByRole('button')).toHaveLength(3);
      await waitFor(() =>
        expect(screen.getByLabelText('Trim Clip result')).toHaveAttribute('src', srcOf(outputs[0]))
      );

      fireEvent.click(within(strip).getByRole('button', { name: 'Show item 3' }));

      await waitFor(() =>
        expect(screen.getByLabelText('Trim Clip result')).toHaveAttribute('src', srcOf(outputs[2]))
      );
      expect(strip.querySelector('.output-strip-label')?.textContent).toBe('3 of 3');
      expect(within(strip).getByRole('button', { name: 'Show item 3' })).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      // The strip shows a frame of each clip; every file is read once.
      expect(strip.querySelectorAll('video.video-frame')).toHaveLength(3);
      expect([...readCalls()].sort()).toEqual([...outputs]);
      expect(dataUpdates()).toEqual([]);
    });

    it('extracted frames are shown as images in the strip, read from disk', async () => {
      readsFiles();
      const frames = ['/out/frame-1.png', '/out/frame-2.png'] as const;
      const data = frozen({ output: frames[0], outputs: frames, outputIsList: true });
      render(wrap(<MediaToolNode id="t1" type="extract-frame" data={data} />));

      const strip = screen.getByRole('group', { name: 'Results of the list' });
      await waitFor(() =>
        expect(
          Array.from(strip.querySelectorAll('img')).map((img) => img.getAttribute('src'))
        ).toEqual(frames.map(srcOf))
      );
      expect(strip.querySelector('video')).toBeNull();
      await waitFor(() =>
        expect(screen.getByAltText('Extract Frame result')).toHaveAttribute('src', srcOf(frames[0]))
      );
    });

    it('has no strip for a single result', () => {
      const data = frozen({ output: 'https://cdn/one.mp4', outputs: ['https://cdn/one.mp4'] });
      render(wrap(<MediaToolNode id="t1" type="trim-clip" data={data} />));

      expect(screen.queryByRole('group', { name: 'Results of the list' })).toBeNull();
      expect(screen.getByLabelText('Trim Clip result')).toHaveAttribute(
        'src',
        'https://cdn/one.mp4'
      );
    });
  });

  describe('settings', () => {
    it('describe the tool and run it through the app', () => {
      const slot = openInspector('t1');
      render(
        wrap(<MediaToolNode id="t1" type="add-audio" data={frozen({ output: null })} selected />)
      );

      expect(within(slot).getByRole('group', { name: 'Add Audio Settings' })).toBeInTheDocument();
      expect(slot).toHaveTextContent(
        'Put a voiceover or music track on a video. Runs on this computer with ffmpeg.'
      );

      fireEvent.click(within(slot).getByRole('button', { name: 'Run Add Audio' }));

      expect(emit).toHaveBeenCalledWith('runNode', { nodeId: 't1' });
      // The node itself never starts ffmpeg.
      expect(invoke).not.toHaveBeenCalled();
      slot.remove();
    });

    it('cannot be run again while it is running', () => {
      const slot = openInspector('t1');
      const data = frozen({ output: null, isProcessing: true });
      render(wrap(<MediaToolNode id="t1" type="add-audio" data={data} selected />));

      const button = within(slot).getByRole('button', { name: 'Working...' });
      expect(button).toBeDisabled();
      expect(within(slot).queryByRole('button', { name: 'Run Add Audio' })).toBeNull();
      slot.remove();
    });

    it.each([
      ['extract-frame', '#extract-frame-position', 'first', { position: 'first' }],
      ['extract-frame', '#extract-frame-timeSeconds', '2.5', { timeSeconds: 2.5 }],
      ['add-audio', '#add-audio-mode', 'mix', { mode: 'mix' }],
      ['trim-clip', '#trim-clip-startSeconds', '1.5', { startSeconds: 1.5 }],
      ['trim-clip', '#trim-clip-durationSeconds', '4', { durationSeconds: 4 }],
      ['join-clips', '#join-clips-filename', 'final-cut.mp4', { filename: 'final-cut.mp4' }],
      [
        'join-clips',
        '#join-clips-destinationFolder',
        'Movies/noder',
        { destinationFolder: 'Movies/noder' },
      ],
    ])('%s: changing %s writes only that setting', (type, selector, value, updates) => {
      const slot = openInspector('t1');
      render(wrap(<MediaToolNode id="t1" type={type} data={frozen({ output: null })} selected />));

      fireEvent.change(slot.querySelector(selector) as HTMLElement, { target: { value } });

      expect(dataUpdates()).toEqual([{ nodeId: 't1', updates, history: true }]);
      slot.remove();
    });

    it('show the defaults of the tool when node data has no settings', () => {
      const slot = openInspector('t1');
      render(
        wrap(
          <MediaToolNode id="t1" type="extract-frame" data={frozen({ output: null })} selected />
        )
      );

      expect((slot.querySelector('#extract-frame-position') as HTMLSelectElement).value).toBe(
        'last'
      );
      expect((slot.querySelector('#extract-frame-timeSeconds') as HTMLInputElement).value).toBe(
        '0'
      );
      slot.remove();
    });
  });

  it.each([
    ['extract-frame', { position: 'last', timeSeconds: 0, destinationFolder: '' }],
    ['join-clips', { destinationFolder: '', filename: '' }],
    ['add-audio', { mode: 'replace', destinationFolder: '' }],
    ['trim-clip', { startSeconds: 0, durationSeconds: 0, destinationFolder: '' }],
  ] as const)(
    'a new %s node has its title, ports, default settings and no output',
    (type, defaults) => {
      const onRemove = vi.fn();
      const node = createToolNode(type)({ id: 'tool-9', handleRemoveNode: onRemove });
      const tool = tools.find((entry) => entry.type === type);

      expect(node.id).toBe('tool-9');
      expect(node.type).toBe(type);
      expect(node.position).toEqual({ x: 0, y: 0 });
      expect(node.data).toEqual({
        title: tool?.title,
        onRemove,
        handles: getNodeSchema(type)?.handles,
        ...defaults,
        output: null,
      });
    }
  );

  it('Add Audio has a video and an audio input; the other tools one video input', () => {
    const ports = (type: (typeof TOOL_TYPES)[number]): string[][] =>
      createToolNode(type)({ id: 'x' }).data.handles.map((handle) => [
        handle.id,
        handle.type,
        String(handle.dataType),
      ]);

    expect(ports('add-audio')).toEqual([
      ['in', 'target', 'video'],
      ['audio-in', 'target', 'audio'],
      ['out', 'source', 'video'],
    ]);
    expect(ports('extract-frame')).toEqual([
      ['in', 'target', 'video'],
      ['out', 'source', 'image'],
    ]);
    expect(ports('join-clips')).toEqual([
      ['in', 'target', 'video'],
      ['out', 'source', 'video'],
    ]);
    expect(ports('trim-clip')).toEqual([
      ['in', 'target', 'video'],
      ['out', 'source', 'video'],
    ]);
  });
});

describe('ComfyUI node', () => {
  const graph = {
    '4': { class_type: 'CLIPTextEncode', inputs: { text: 'a quiet harbor' } },
    '5': { class_type: 'KSampler', inputs: { seed: 42 } },
    '8': { class_type: 'SaveImage', inputs: { images: ['7', 0] } },
  };

  function importJson(json: string) {
    const file = new File([json], 'harbor.json', { type: 'application/json' });
    Object.defineProperty(file, 'text', { value: async () => json });
    fireEvent.change(screen.getByLabelText('ComfyUI API workflow'), { target: { files: [file] } });
  }

  it('imports one undoable workflow, maps its fields and only runs on request', async () => {
    const { data } = createComfyNode({ id: 'c1' });
    const { rerender } = render(wrap(<ComfyUINode id="c1" data={data} />));
    importJson(JSON.stringify(graph));
    await waitFor(() => expect(dataUpdates()).toHaveLength(1));
    const { updates } = dataUpdates()[0]!;
    expect(updates).toMatchObject({
      model: 'harbor.json',
      comfyGraph: graph,
      promptField: expect.stringContaining('4'),
      seedField: expect.stringContaining('5'),
      outputId: '8',
    });
    expect(emit).not.toHaveBeenCalledWith('runNode', expect.anything());
    rerender(wrap(<ComfyUINode id="c1" data={{ ...data, ...updates }} />));
    fireEvent.change(screen.getByLabelText('Enter your prompt'), { target: { value: 'fog' } });
    expect(dataUpdates()[1]?.updates).toEqual({ prompt: 'fog' });
    fireEvent.click(screen.getByRole('button', { name: 'Submit prompt' }));
    expect(emit).toHaveBeenCalledWith('runNode', { nodeId: 'c1' });
  });

  it('retains the current workflow if a replacement is invalid', async () => {
    const slot = document.createElement('div');
    useInspectorStore.setState({ nodeId: 'c1', slot });
    const data = frozen({ comfyGraph: graph, model: 'harbor.json', outputId: '8' });
    render(wrap(<ComfyUINode id="c1" data={data} selected />));
    importJson('{');
    expect(await within(slot).findByRole('alert')).toHaveTextContent('Export (API)');
    expect(slot).toHaveTextContent('harbor.json');
    expect(dataUpdates()).toEqual([]);
  });
});
