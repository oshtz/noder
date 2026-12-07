import type { ReactNode } from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { ReactFlowProvider, useStoreApi, type Edge, type Node } from '@xyflow/react';
import { useChipPreview, useConnectedChips, useConnectedImages } from './useConnectedChips';
import { useMediaPreviewStore } from '../stores/useMediaPreviewStore';

const wrapper = ({ children }: { children: ReactNode }) => (
  <ReactFlowProvider>{children}</ReactFlowProvider>
);

const node = (id: string, type: string, data: Record<string, unknown>): Node => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data,
});

const edge = (source: string, target: string, targetHandle = 'in'): Edge => ({
  id: `${source}-${target}`,
  source,
  target,
  targetHandle,
});

function useGraph<T>(read: () => T) {
  const store = useStoreApi();
  const value = read();
  const setGraph = (nodes: Node[], edges: Edge[]): void =>
    store.setState({
      edges,
      nodeLookup: new Map(nodes.map((item) => [item.id, item])),
    } as never);
  return { value, setGraph };
}

describe('useConnectedChips', () => {
  it('maps the connected chips to their content', () => {
    const { result } = renderHook(() => useGraph(() => useConnectedChips('target')), { wrapper });
    expect(result.current.value).toEqual({});

    act(() =>
      result.current.setGraph(
        [
          node('chip-1', 'chip', { chipId: 'STYLE', content: 'noir' }),
          node('chip-1700000000000', 'chip', { chipId: '', content: 'a fox' }),
          node('other-chip', 'chip', { chipId: 'UNUSED', content: 'x' }),
          node('text-1', 'text', { content: 'not a chip' }),
          node('target', 'image', {}),
        ],
        [
          edge('chip-1', 'target'),
          edge('chip-1700000000000', 'target'),
          edge('text-1', 'target'),
          edge('other-chip', 'somewhere-else'),
        ]
      )
    );

    expect(result.current.value).toEqual({ STYLE: 'noir', CHIP1700: 'a fox' });
  });

  it('keeps the same object while the chips are unchanged', () => {
    const { result } = renderHook(() => useGraph(() => useConnectedChips('target')), { wrapper });
    const nodes = [
      node('chip-1', 'chip', { chipId: 'STYLE', content: 'noir' }),
      node('target', 'image', {}),
    ];
    const edges = [edge('chip-1', 'target')];

    act(() => result.current.setGraph(nodes, edges));
    const first = result.current.value;

    // An unrelated change to the graph (a node moved, say).
    act(() => result.current.setGraph([...nodes, node('extra', 'text', {})], edges));

    expect(result.current.value).toBe(first);

    act(() =>
      result.current.setGraph(
        [
          node('chip-1', 'chip', { chipId: 'STYLE', content: 'pastel' }),
          node('target', 'image', {}),
        ],
        edges
      )
    );
    expect(result.current.value).toEqual({ STYLE: 'pastel' });
  });
});

describe('useChipPreview', () => {
  it('fills the prompt placeholders with chip content', () => {
    const { result } = renderHook(
      () => useGraph(() => useChipPreview('target', 'a __STYLE__ portrait')),
      { wrapper }
    );
    expect(result.current.value).toMatchObject({
      hasChipsConnected: false,
      promptWithChips: 'a __STYLE__ portrait',
    });

    act(() =>
      result.current.setGraph(
        [node('chip-1', 'chip', { chipId: 'STYLE', content: 'noir' }), node('target', 'image', {})],
        [edge('chip-1', 'target')]
      )
    );

    expect(result.current.value).toMatchObject({
      hasChipsConnected: true,
      promptWithChips: 'a noir portrait',
    });
  });
});

describe('useConnectedImages', () => {
  beforeEach(() => {
    useMediaPreviewStore.setState({ previews: {} });
  });

  it('lists the images that feed the node', () => {
    const { result } = renderHook(() => useGraph(() => useConnectedImages('target')), { wrapper });

    act(() =>
      result.current.setGraph(
        [
          node('img', 'image', { title: 'Image Generation', output: 'https://cdn/out.png' }),
          node('local', 'media', { title: 'Media', mediaType: 'image', mediaPath: '/tmp/a.png' }),
          node('remote', 'media', { mediaType: 'image', mediaPath: 'https://site/b.png' }),
          node('clip', 'media', { mediaType: 'video', mediaPath: 'https://site/c.mp4' }),
          node('words', 'text', { output: 'hello' }),
          node('target', 'image', {}),
        ],
        [
          edge('img', 'target'),
          edge('local', 'target'),
          edge('remote', 'target'),
          edge('clip', 'target'),
          edge('words', 'target'),
        ]
      )
    );

    expect(result.current.value).toEqual([
      { sourceId: 'img', title: 'Image Generation', url: 'https://cdn/out.png' },
      // A local file has no displayable source until its preview is loaded.
      { sourceId: 'local', title: 'Media', url: null },
      { sourceId: 'remote', title: 'media', url: 'https://site/b.png' },
    ]);
  });

  it('uses a media node’s loaded preview', () => {
    const { result } = renderHook(() => useGraph(() => useConnectedImages('target')), { wrapper });
    act(() =>
      result.current.setGraph(
        [
          node('local', 'media', { title: 'Media', mediaType: 'image', mediaPath: '/tmp/a.png' }),
          node('target', 'image', {}),
        ],
        [edge('local', 'target')]
      )
    );

    act(() => useMediaPreviewStore.getState().setPreview('local', 'data:image/png;base64,AAAA'));

    expect(result.current.value[0].url).toBe('data:image/png;base64,AAAA');

    act(() => useMediaPreviewStore.getState().setPreview('local', null));
    expect(result.current.value[0].url).toBeNull();
  });
});
