/**
 * Which ports the assistant connects when it names no handle.
 *
 * Unlike assistantToolExecutor.test.ts, this file uses the app's real node
 * definitions, so the ports are the ones on the canvas.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createToolExecutor } from './assistantToolExecutor';
import { nodeTypes } from '../nodes';

type Connection = {
  source: string;
  target: string;
  dataType?: string;
  sourceHandle?: string;
  targetHandle?: string;
};

const NODE_TYPES = [
  'text',
  'image',
  'video',
  'audio',
  'media',
  'list',
  'element',
  'extract-frame',
  'join-clips',
  'add-audio',
];

/** One node per type, with the type as its id. */
const nodes = NODE_TYPES.map((type) => ({ id: type, type, position: { x: 0, y: 0 }, data: {} }));

const connect = async (connection: Connection): Promise<string> => {
  const executor = createToolExecutor({
    getNodes: () => nodes,
    getEdges: () => [],
    setNodes: vi.fn(),
    setEdges: vi.fn(),
    handleRemoveNode: vi.fn(),
    addValidationErrors: vi.fn(),
    runWorkflow: vi.fn(),
    focusCanvas: vi.fn(),
    allowedNodeTypes: null,
  } as unknown as Parameters<typeof createToolExecutor>[0]);
  const result = (await executor.executeToolCall({
    function: {
      name: 'workflow_connect',
      arguments: JSON.stringify({ connections: [connection] }),
    },
  } as Parameters<typeof executor.executeToolCall>[0])) as {
    createdEdges?: { sourceHandle: string; targetHandle: string }[];
  };
  const created = result.createdEdges ?? [];
  expect(created).toHaveLength(1);
  return `${created[0].sourceHandle} -> ${created[0].targetHandle}`;
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('assistant connections on the real node ports', () => {
  it('the nodes under test have the ports these tests rely on', () => {
    const ports = (type: string): string[] =>
      (
        (nodeTypes as Record<string, { defaultData?: { handles?: { id: string }[] } }>)[type]
          ?.defaultData?.handles ?? []
      ).map((handle) => handle.id);

    expect(ports('video')).toEqual([
      'in',
      'start-frame',
      'end-frame',
      'reference',
      'audio-in',
      'video-out',
    ]);
    expect(ports('image')).toEqual(['in', 'reference', 'out']);
    expect(ports('add-audio')).toEqual(['in', 'audio-in', 'out']);
  });

  it('connects an image to a video node’s general input, not a named port', async () => {
    expect(await connect({ source: 'image', target: 'video', dataType: 'image' })).toBe(
      'out -> in'
    );
    expect(await connect({ source: 'image', target: 'video' })).toBe('out -> in');
  });

  it('connects audio to a video node’s general input, which takes any type', async () => {
    expect(await connect({ source: 'audio', target: 'video', dataType: 'audio' })).toBe(
      'out -> in'
    );
  });

  it('connects an element or a list to an image node’s general input', async () => {
    expect(await connect({ source: 'element', target: 'image', dataType: 'image' })).toBe(
      'out -> in'
    );
    expect(await connect({ source: 'list', target: 'image', dataType: 'text' })).toBe('out -> in');
  });

  it('uses the named audio port of Add Audio, whose first port only takes video', async () => {
    expect(await connect({ source: 'audio', target: 'add-audio', dataType: 'audio' })).toBe(
      'out -> audio-in'
    );
  });

  it('connects a clip to the video port of Add Audio and Join Clips from the video output', async () => {
    expect(await connect({ source: 'video', target: 'add-audio', dataType: 'video' })).toBe(
      'video-out -> in'
    );
    expect(await connect({ source: 'video', target: 'join-clips', dataType: 'video' })).toBe(
      'video-out -> in'
    );
    expect(await connect({ source: 'video', target: 'extract-frame' })).toBe('video-out -> in');
  });

  it('keeps the handles the assistant names', async () => {
    expect(
      await connect({
        source: 'image',
        target: 'video',
        sourceHandle: 'out',
        targetHandle: 'end-frame',
      })
    ).toBe('out -> end-frame');
    expect(await connect({ source: 'media', target: 'image', targetHandle: 'reference' })).toBe(
      'out -> reference'
    );
  });

  // Suspected bug (low impact): the audio node's output is typed "any", so without an
  // explicit dataType the track is connected to the Video port ("out -> in").
  it('connects an audio node to the audio port of Add Audio when no data type is given', async () => {
    expect(await connect({ source: 'audio', target: 'add-audio' })).toBe('out -> audio-in');
    expect(await connect({ source: 'audio', target: 'add-audio', sourceHandle: 'out' })).toBe(
      'out -> audio-in'
    );
  });
});
