import { describe, expect, it, vi, beforeEach } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { clearSalvagedItems, executeWorkflow } from './workflowExecutor';
import { clearSchemaCache } from './replicateSchemaCache';
import { getEffectiveChipId } from './chips';
import { emit } from './eventBus';
import { useSettingsStore } from '../stores/useSettingsStore';
import { useMediaPreviewStore } from '../stores/useMediaPreviewStore';
import { RunCancelledError, STOPPED_MESSAGE } from '../engine/errors';
import { hashRequest } from '../engine/hash';
import { prepareNodeRequest } from '../engine/prepare';
import { runPreparedRequest } from '../engine/providers';

// `invoke` and the event bus are mocked globally in src/test-setup.js.
//
// Providers: `runPreparedRequest` is wrapped in a mock that calls the real
// implementation by default (so the Tauri `invoke` mock is the only thing
// between the executor and the network). Tests that are about the executor
// itself replace it with `stubProvider(...)`.
vi.mock('../engine/providers', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, runPreparedRequest: vi.fn(actual.runPreparedRequest) };
});

const mockInvoke = vi.mocked(invoke);
const mockRunPrepared = vi.mocked(runPreparedRequest);

// =============================================================================
// Helpers
// =============================================================================

/** Route `invoke(command, args)` to per-command handlers; anything else rejects. */
const routeInvoke = (handlers) => {
  mockInvoke.mockImplementation(async (command, args) => {
    if (!(command in handlers)) throw new Error(`Unexpected command: ${command}`);
    const handler = handlers[command];
    return typeof handler === 'function' ? handler(args) : handler;
  });
};

const invokeCalls = (command) =>
  mockInvoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

/** Replace the provider call. `impl(prepared, hooks)` returns `{ values, id? }`. */
const stubProvider = (impl) => mockRunPrepared.mockImplementation(async (...args) => impl(...args));

/** The prompt a prepared request carries, whatever its provider. */
const promptOf = (prepared) => {
  if (prepared.mode !== 'chat') return prepared.input.prompt;
  const content = prepared.chat.messages[0].content;
  return typeof content === 'string' ? content : content[0].text;
};

/** Provider that echoes the prompt, so outputs depend on inputs. */
const echoProvider = (prepared) => ({ values: [`echo:${promptOf(prepared)}`] });

const hangUntilAborted = (_prepared, hooks) =>
  new Promise((_resolve, reject) => {
    hooks.signal.addEventListener('abort', () => reject(new RunCancelledError()), { once: true });
  });

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const edge = (source, target, sourceHandle = 'out', targetHandle = 'in') => ({
  id: `${source}->${target}`,
  source,
  target,
  sourceHandle,
  targetHandle,
});

// Node factories. Generation nodes use providers that need no schema lookup
// (OpenRouter for text, fal.ai for media), so preparing them is offline.
const createMediaNode = (id, overrides = {}) => ({
  id,
  type: 'media',
  data: {
    mediaType: 'image',
    mediaPath: '/tmp/image.png',
    replicateFileId: null,
    replicateUrl: null,
    ...overrides,
  },
});

const createTextNode = (id, overrides = {}) => ({
  id,
  type: 'text',
  data: {
    model: 'openai/gpt-4o-mini',
    provider: 'openrouter',
    prompt: `prompt of ${id}`,
    ...overrides,
  },
});

const createImageNode = (id, overrides = {}) => ({
  id,
  type: 'image',
  data: { model: 'fal-ai/flux/dev', prompt: `prompt of ${id}`, ...overrides },
});

const createVideoNode = (id, overrides = {}) => ({
  id,
  type: 'video',
  data: { model: 'fal-ai/ltx-video', prompt: `prompt of ${id}`, ...overrides },
});

const createAudioNode = (id, overrides = {}) => ({
  id,
  type: 'audio',
  data: { model: 'fal-ai/stable-audio', prompt: `prompt of ${id}`, ...overrides },
});

const createUpscalerNode = (id, overrides = {}) => ({
  id,
  type: 'upscaler',
  data: {
    model: 'fal-ai/clarity-upscaler',
    imageUrl: 'https://example.com/source.png',
    ...overrides,
  },
});

const createChipNode = (id, overrides = {}) => ({
  id,
  type: 'chip',
  data: {
    content: 'test chip content',
    chipId: 'TEST_CHIP',
    ...overrides,
  },
});

const createDisplayTextNode = (id, overrides = {}) => ({
  id,
  type: 'display-text',
  data: { ...overrides },
});

const createMarkdownNode = (id, overrides = {}) => ({
  id,
  type: 'markdown',
  data: { ...overrides },
});

/**
 * Run a workflow once and return its nodes the way the app stores results:
 * each generated node keeps its output, the hash of the request that produced
 * it (`outputKey`) and the time it ran.
 */
const runAndStoreOutputs = async (nodes, edges = []) => {
  const completed = new Map();
  const result = await executeWorkflow({
    nodes,
    edges,
    onNodeComplete: (node, output, meta) => completed.set(node.id, { output, meta }),
  });
  expect(result.success).toBe(true);

  return nodes.map((node) => {
    const entry = completed.get(node.id);
    if (!entry?.meta?.requestKey) return node;
    const payload = Object.values(entry.output)[0];
    return {
      ...node,
      data: {
        ...node.data,
        output: payload.value,
        outputs: payload.values,
        outputKey: entry.meta.requestKey,
        lastRunAt: Date.now(),
      },
    };
  });
};

const UPLOAD_RESPONSE = {
  id: 'file-123',
  urls: { get: 'https://api.replicate.com/v1/files/file-123' },
  content_type: 'image/png',
  size: 1024,
  expires_at: '2099-01-01T00:00:00Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  mockInvoke.mockReset();
  mockRunPrepared.mockReset();
  clearSchemaCache();
  useSettingsStore.setState({
    replicateApiKey: '',
    falApiKey: '',
    openRouterApiKey: '',
    openaiApiKey: '',
    anthropicApiKey: '',
    geminiApiKey: '',
  });
  useMediaPreviewStore.setState({ previews: {} });
});

// =============================================================================
// Layers and ordering
// =============================================================================

describe('executeWorkflow: layered execution', () => {
  it('runs each node after the nodes it depends on and feeds it their output', async () => {
    stubProvider(echoProvider);
    const events = [];
    const nodes = [
      createDisplayTextNode('show'),
      createTextNode('second', { prompt: 'own prompt of second' }),
      createTextNode('first', { prompt: 'write a haiku' }),
    ];
    const edges = [edge('first', 'second'), edge('second', 'show')];

    const result = await executeWorkflow({
      nodes,
      edges,
      onNodeStart: (node) => events.push(`start:${node.id}`),
      onNodeComplete: (node) => events.push(`complete:${node.id}`),
    });

    expect(result.success).toBe(true);
    expect(events).toEqual([
      'start:first',
      'complete:first',
      'start:second',
      'complete:second',
      'start:show',
      'complete:show',
    ]);

    // The connected text replaces the downstream node's own prompt.
    expect(mockRunPrepared.mock.calls.map(([prepared]) => promptOf(prepared))).toEqual([
      'write a haiku',
      'echo:write a haiku',
    ]);
    expect(result.nodeOutputs.second.out.value).toBe('echo:echo:write a haiku');
  });

  it('starts every node of a layer before any of them finishes', async () => {
    const pending = { a: deferred(), b: deferred() };
    stubProvider((prepared) => pending[promptOf(prepared)].promise);
    const onNodeStart = vi.fn();
    const onNodeComplete = vi.fn();

    const run = executeWorkflow({
      nodes: [createTextNode('a', { prompt: 'a' }), createTextNode('b', { prompt: 'b' })],
      edges: [],
      onNodeStart,
      onNodeComplete,
    });

    await vi.waitFor(() => expect(mockRunPrepared).toHaveBeenCalledTimes(2));
    expect(onNodeStart).toHaveBeenCalledTimes(2);
    expect(onNodeComplete).not.toHaveBeenCalled();

    // Finishing out of order is fine: both belong to the same layer.
    pending.b.resolve({ values: ['from b'] });
    pending.a.resolve({ values: ['from a'] });
    const result = await run;

    expect(result.success).toBe(true);
    expect(onNodeComplete.mock.calls.map(([node]) => node.id)).toEqual(['b', 'a']);
    expect(result.nodeOutputs.a.out.value).toBe('from a');
    expect(result.nodeOutputs.b.out.value).toBe('from b');
  });

  it('does not start a layer until the whole previous layer is done', async () => {
    const slow = deferred();
    stubProvider((prepared) =>
      promptOf(prepared) === 'slow' ? slow.promise : { values: ['quick'] }
    );
    const onNodeStart = vi.fn();
    const nodes = [
      createTextNode('slow', { prompt: 'slow' }),
      createTextNode('quick', { prompt: 'quick' }),
      createDisplayTextNode('after-quick'),
    ];

    const run = executeWorkflow({
      nodes,
      edges: [edge('quick', 'after-quick')],
      onNodeStart,
    });

    await vi.waitFor(() => expect(mockRunPrepared).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onNodeStart.mock.calls.map(([node]) => node.id)).toEqual(['slow', 'quick']);

    slow.resolve({ values: ['finally'] });
    await run;
    expect(onNodeStart.mock.calls.map(([node]) => node.id)).toEqual([
      'slow',
      'quick',
      'after-quick',
    ]);
  });

  it('collects several connections to one handle', async () => {
    stubProvider(echoProvider);
    const nodes = [
      createChipNode('chip1', { content: 'value1', chipId: 'CHIP1' }),
      createChipNode('chip2', { content: 'value2', chipId: 'CHIP2' }),
      createTextNode('text1', { prompt: '__CHIP1__ and __CHIP2__' }),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('chip1', 'text1'), edge('chip2', 'text1')],
    });

    expect(result.success).toBe(true);
    expect(promptOf(mockRunPrepared.mock.calls[0][0])).toBe('value1 and value2');
  });

  it('fails the run when the graph has a cycle', async () => {
    const onNodeStart = vi.fn();
    const nodes = [createDisplayTextNode('a'), createDisplayTextNode('b')];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('a', 'b'), edge('b', 'a')],
      onNodeStart,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Cyclic dependency detected/);
    expect(result.errors).toHaveLength(1);
    expect(result.stopped).toBeUndefined();
    expect(onNodeStart).not.toHaveBeenCalled();
  });

  it('handles an empty workflow', async () => {
    const result = await executeWorkflow({ nodes: [], edges: [] });

    expect(result.success).toBe(true);
    expect(result.completedCount).toBe(0);
    expect(result.nodeOutputs).toEqual({});
  });

  it('handles a large layer', async () => {
    const nodes = Array.from({ length: 20 }, (_, i) =>
      createChipNode(`chip${i}`, { content: `value${i}`, chipId: `CHIP${i}` })
    );

    const result = await executeWorkflow({ nodes, edges: [] });

    expect(result.success).toBe(true);
    expect(result.completedCount).toBe(20);
    expect(result.nodeOutputs.chip7.out.value).toBe('value7');
  });
});

// =============================================================================
// Generation nodes
// =============================================================================

describe('executeWorkflow: generation node output', () => {
  it('publishes a text result on the "out" handle', async () => {
    stubProvider(() => ({ values: ['Hello there'] }));
    const onNodeComplete = vi.fn();
    const node = createTextNode('text1');

    const result = await executeWorkflow({ nodes: [node], edges: [], onNodeComplete });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.text1).toEqual({
      out: {
        type: 'text',
        value: 'Hello there',
        values: ['Hello there'],
        metadata: { model: 'openai/gpt-4o-mini', provider: 'openrouter' },
      },
    });
    expect(onNodeComplete).toHaveBeenCalledTimes(1);
    expect(onNodeComplete).toHaveBeenCalledWith(node, result.nodeOutputs.text1, {
      requestKey: expect.stringMatching(/^[0-9a-z]+-[0-9a-f]{16}$/),
    });
  });

  it('keeps every file of a multi-output image result and records the request id', async () => {
    stubProvider(() => ({
      id: 'req-42',
      values: ['https://fal.media/a.png', 'https://fal.media/b.png'],
    }));

    const result = await executeWorkflow({ nodes: [createImageNode('image1')], edges: [] });

    expect(result.nodeOutputs.image1).toEqual({
      out: {
        type: 'image',
        value: 'https://fal.media/a.png',
        values: ['https://fal.media/a.png', 'https://fal.media/b.png'],
        metadata: { model: 'fal-ai/flux/dev', provider: 'fal', predictionId: 'req-42' },
      },
    });
  });

  it('publishes a video result on the "video-out" handle', async () => {
    stubProvider(() => ({ id: 'req-1', values: ['https://fal.media/v.mp4'] }));

    const result = await executeWorkflow({ nodes: [createVideoNode('video1')], edges: [] });

    expect(Object.keys(result.nodeOutputs.video1)).toEqual(['video-out']);
    expect(result.nodeOutputs.video1['video-out']).toEqual({
      type: 'video',
      value: 'https://fal.media/v.mp4',
      values: ['https://fal.media/v.mp4'],
      metadata: { model: 'fal-ai/ltx-video', provider: 'fal', predictionId: 'req-1' },
    });
  });

  it('publishes audio and upscaler results on "out" with their data type', async () => {
    stubProvider((prepared) => ({ values: [`https://fal.media/${prepared.outputType}`] }));

    const result = await executeWorkflow({
      nodes: [createAudioNode('audio1'), createUpscalerNode('upscaler1')],
      edges: [],
    });

    expect(Object.keys(result.nodeOutputs.audio1)).toEqual(['out']);
    expect(result.nodeOutputs.audio1.out).toMatchObject({
      type: 'audio',
      value: 'https://fal.media/audio',
      values: ['https://fal.media/audio'],
    });
    expect(Object.keys(result.nodeOutputs.upscaler1)).toEqual(['out']);
    expect(result.nodeOutputs.upscaler1.out).toMatchObject({
      type: 'image',
      value: 'https://fal.media/image',
      values: ['https://fal.media/image'],
    });
  });

  it('uses an empty value when the provider returns nothing', async () => {
    stubProvider(() => ({ values: [] }));

    const result = await executeWorkflow({ nodes: [createTextNode('text1')], edges: [] });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.text1.out).toMatchObject({ type: 'text', value: '', values: [] });
  });

  it('records the resolved model when the node has none', async () => {
    stubProvider(() => ({ values: ['ok'] }));
    useSettingsStore.setState({ defaultTextModel: 'anthropic/claude-3.5-haiku' });

    const result = await executeWorkflow({
      nodes: [createTextNode('text1', { model: undefined, provider: 'anthropic' })],
      edges: [],
    });

    expect(result.nodeOutputs.text1.out.metadata).toEqual({
      model: 'claude-3-5-haiku',
      provider: 'anthropic',
    });
  });

  it('hands the prepared request and the abort signal to the provider', async () => {
    stubProvider(() => ({ values: ['ok'] }));
    const controller = new AbortController();
    const node = createTextNode('text1', { prompt: 'Say hi', temperature: 0.2 });

    await executeWorkflow({ nodes: [node], edges: [], signal: controller.signal });

    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    const [prepared, hooks] = mockRunPrepared.mock.calls[0];
    expect(prepared).toEqual(await prepareNodeRequest(node, {}));
    expect(prepared).toMatchObject({
      mode: 'chat',
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      chat: { messages: [{ role: 'user', content: 'Say hi' }], temperature: 0.2 },
    });
    expect(hooks.signal).toBe(controller.signal);
  });

  it('reports the hash of the prepared request as requestKey', async () => {
    stubProvider(() => ({ values: ['ok'] }));
    const onNodeComplete = vi.fn();
    const node = createImageNode('image1', { prompt: 'a cat', seed: 3 });

    await executeWorkflow({ nodes: [node], edges: [], onNodeComplete });

    const expectedKey = hashRequest(await prepareNodeRequest(node, {}));
    expect(onNodeComplete.mock.calls[0][2]).toEqual({ requestKey: expectedKey });
  });

  it('tells downstream nodes about a new output', async () => {
    stubProvider(() => ({ values: ['generated text'] }));
    const nodes = [
      createTextNode('text1'),
      createDisplayTextNode('show1'),
      createDisplayTextNode('show2'),
    ];
    const edges = [edge('text1', 'show1'), edge('text1', 'show2', 'out', 'text-in')];

    const result = await executeWorkflow({ nodes, edges });

    const content = result.nodeOutputs.text1.out;
    expect(emit).toHaveBeenCalledWith('nodeContentChanged', {
      sourceId: 'text1',
      targetId: 'show1',
      sourceHandle: 'out',
      targetHandle: 'in',
      content,
    });
    expect(emit).toHaveBeenCalledWith('nodeContentChanged', {
      sourceId: 'text1',
      targetId: 'show2',
      sourceHandle: 'out',
      targetHandle: 'text-in',
      content,
    });
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('sends live updates over edges that use an older handle name', async () => {
    stubProvider(() => ({ values: ['generated text'] }));
    const nodes = [createTextNode('text1'), createDisplayTextNode('show1')];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('text1', 'show1', 'text-out')],
    });

    expect(emit).toHaveBeenCalledWith('nodeContentChanged', {
      sourceId: 'text1',
      targetId: 'show1',
      sourceHandle: 'text-out',
      targetHandle: 'in',
      content: result.nodeOutputs.text1.out,
    });
  });

  it('feeds a video output to the node connected to "video-out"', async () => {
    stubProvider((prepared) =>
      prepared.outputType === 'video'
        ? { values: ['https://fal.media/v.mp4'] }
        : { values: ['https://fal.media/v2.mp4'] }
    );
    const nodes = [
      createVideoNode('video1'),
      createVideoNode('video2', { prompt: 'restyle', model: 'fal-ai/video-to-video' }),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('video1', 'video2', 'video-out', 'in')],
    });

    expect(result.success).toBe(true);
    expect(mockRunPrepared.mock.calls[1][0].input).toEqual({
      prompt: 'restyle',
      video_url: 'https://fal.media/v.mp4',
    });
  });
});

// =============================================================================
// Reusing stored outputs
// =============================================================================

describe('executeWorkflow: reusing stored outputs', () => {
  it('reuses a node whose stored outputKey matches the request', async () => {
    stubProvider(() => ({ values: ['first result', 'second file'] }));
    const [stored] = await runAndStoreOutputs([createTextNode('text1')]);
    mockRunPrepared.mockClear();
    vi.mocked(emit).mockClear();

    const onNodeStart = vi.fn();
    const onNodeComplete = vi.fn();
    const onNodeSkip = vi.fn();
    const onProgress = vi.fn();
    const result = await executeWorkflow({
      nodes: [stored],
      edges: [],
      onNodeStart,
      onNodeComplete,
      onNodeSkip,
      onProgress,
    });

    expect(mockRunPrepared).not.toHaveBeenCalled();
    expect(onNodeStart).not.toHaveBeenCalled();
    expect(onNodeComplete).not.toHaveBeenCalled();
    expect(onNodeSkip).toHaveBeenCalledTimes(1);
    expect(onNodeSkip).toHaveBeenCalledWith(stored, 'reused');

    expect(result.success).toBe(true);
    expect(result.reusedNodes).toEqual(['text1']);
    expect(result.skippedNodes).toEqual([]);
    expect(result.completedCount).toBe(1);
    expect(onProgress).toHaveBeenLastCalledWith({ completed: 1, total: 1, percentage: 100 });
    expect(result.nodeOutputs.text1).toEqual({
      out: {
        type: 'text',
        value: 'first result',
        values: ['first result', 'second file'],
        metadata: { model: 'openai/gpt-4o-mini', provider: 'openrouter', reused: true },
      },
    });
    // Nothing new was produced, so downstream nodes are not notified.
    expect(emit).not.toHaveBeenCalled();
  });

  it('runs the node again when its request changed', async () => {
    stubProvider(echoProvider);
    const [stored] = await runAndStoreOutputs([createTextNode('text1', { prompt: 'before' })]);
    mockRunPrepared.mockClear();

    const edited = { ...stored, data: { ...stored.data, prompt: 'after' } };
    const onNodeStart = vi.fn();
    const onNodeSkip = vi.fn();
    const onNodeComplete = vi.fn();
    const result = await executeWorkflow({
      nodes: [edited],
      edges: [],
      onNodeStart,
      onNodeSkip,
      onNodeComplete,
    });

    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(onNodeStart).toHaveBeenCalledTimes(1);
    expect(onNodeSkip).not.toHaveBeenCalled();
    expect(result.reusedNodes).toEqual([]);
    expect(result.nodeOutputs.text1.out.value).toBe('echo:after');
    expect(result.nodeOutputs.text1.out.metadata).not.toHaveProperty('reused');
    expect(onNodeComplete.mock.calls[0][2].requestKey).not.toBe(stored.data.outputKey);
  });

  it('runs the node again when a setting other than the prompt changed', async () => {
    stubProvider(echoProvider);
    const [stored] = await runAndStoreOutputs([createImageNode('image1', { seed: 1 })]);
    mockRunPrepared.mockClear();

    for (const change of [{ seed: 2 }, { model: 'fal-ai/flux/schnell' }, { negativePrompt: 'x' }]) {
      mockRunPrepared.mockClear();
      const result = await executeWorkflow({
        nodes: [{ ...stored, data: { ...stored.data, ...change } }],
        edges: [],
      });

      expect(mockRunPrepared).toHaveBeenCalledTimes(1);
      expect(result.reusedNodes).toEqual([]);
    }
  });

  it('runs a forced node again even though its request is unchanged', async () => {
    stubProvider(() => ({ values: ['first'] }));
    const stored = await runAndStoreOutputs([createTextNode('keep'), createTextNode('redo')]);
    mockRunPrepared.mockClear();
    stubProvider(() => ({ values: ['second'] }));

    const onNodeStart = vi.fn();
    const onNodeSkip = vi.fn();
    const onNodeComplete = vi.fn();
    const result = await executeWorkflow({
      nodes: stored,
      edges: [],
      forceNodeIds: ['redo'],
      onNodeStart,
      onNodeSkip,
      onNodeComplete,
    });

    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(promptOf(mockRunPrepared.mock.calls[0][0])).toBe('prompt of redo');
    expect(onNodeStart.mock.calls.map(([node]) => node.id)).toEqual(['redo']);
    expect(onNodeComplete.mock.calls.map(([node]) => node.id)).toEqual(['redo']);
    expect(onNodeSkip.mock.calls.map(([node, reason]) => [node.id, reason])).toEqual([
      ['keep', 'reused'],
    ]);
    expect(result.reusedNodes).toEqual(['keep']);
    expect(result.nodeOutputs.keep.out.value).toBe('first');
    expect(result.nodeOutputs.redo.out.value).toBe('second');
    // The request itself did not change, so the key is the same as before.
    expect(onNodeComplete.mock.calls[0][2].requestKey).toBe(stored[1].data.outputKey);
  });

  it('reuses a downstream node when a forced upstream node produces the same output', async () => {
    stubProvider(echoProvider);
    const nodes = [createTextNode('up', { prompt: 'idea' }), createTextNode('down')];
    const edges = [edge('up', 'down')];
    const stored = await runAndStoreOutputs(nodes, edges);
    mockRunPrepared.mockClear();

    const result = await executeWorkflow({ nodes: stored, edges, forceNodeIds: ['up'] });

    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(result.reusedNodes).toEqual(['down']);
    expect(result.nodeOutputs.down.out.value).toBe('echo:echo:idea');
  });

  it('runs a downstream node again when a forced upstream node produces a new output', async () => {
    stubProvider(echoProvider);
    const nodes = [createTextNode('up', { prompt: 'idea' }), createTextNode('down')];
    const edges = [edge('up', 'down')];
    const stored = await runAndStoreOutputs(nodes, edges);
    mockRunPrepared.mockClear();
    stubProvider((prepared) => ({ values: [`again:${promptOf(prepared)}`] }));

    const result = await executeWorkflow({ nodes: stored, edges, forceNodeIds: ['up'] });

    expect(mockRunPrepared).toHaveBeenCalledTimes(2);
    expect(result.reusedNodes).toEqual([]);
    expect(result.nodeOutputs.down.out.value).toBe('again:again:idea');
  });

  it('feeds the reused output of an upstream node to the nodes after it', async () => {
    stubProvider(echoProvider);
    const nodes = [createTextNode('up', { prompt: 'idea' }), createTextNode('down')];
    const edges = [edge('up', 'down')];
    const stored = await runAndStoreOutputs(nodes, edges);
    mockRunPrepared.mockClear();

    // Only the downstream node is forced; its input must be the stored upstream output.
    const result = await executeWorkflow({ nodes: stored, edges, forceNodeIds: ['down'] });

    expect(result.reusedNodes).toEqual(['up']);
    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(promptOf(mockRunPrepared.mock.calls[0][0])).toBe('echo:idea');
  });

  it('runs everything when reuseOutputs is false', async () => {
    stubProvider(() => ({ values: ['first'] }));
    const stored = await runAndStoreOutputs([createTextNode('a'), createImageNode('b')]);
    mockRunPrepared.mockClear();

    const onNodeSkip = vi.fn();
    const result = await executeWorkflow({
      nodes: stored,
      edges: [],
      reuseOutputs: false,
      onNodeSkip,
    });

    expect(mockRunPrepared).toHaveBeenCalledTimes(2);
    expect(onNodeSkip).not.toHaveBeenCalled();
    expect(result.reusedNodes).toEqual([]);
  });

  it('does not reuse an output without a recorded request hash by default', async () => {
    stubProvider(() => ({ values: ['new'] }));
    const node = createTextNode('text1', { output: 'old result from an earlier version' });

    const result = await executeWorkflow({ nodes: [node], edges: [] });

    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(result.reusedNodes).toEqual([]);
    expect(result.nodeOutputs.text1.out.value).toBe('new');
  });

  it('reuses an output without a recorded request hash when reuseUnkeyedOutputs is set', async () => {
    stubProvider(() => ({ values: ['new'] }));
    const node = createTextNode('text1', { output: 'old result from an earlier version' });
    const onNodeSkip = vi.fn();

    const result = await executeWorkflow({
      nodes: [node],
      edges: [],
      reuseUnkeyedOutputs: true,
      onNodeSkip,
    });

    expect(mockRunPrepared).not.toHaveBeenCalled();
    expect(onNodeSkip).toHaveBeenCalledWith(node, 'reused');
    expect(result.reusedNodes).toEqual(['text1']);
    expect(result.nodeOutputs.text1.out).toMatchObject({
      value: 'old result from an earlier version',
      values: ['old result from an earlier version'],
      metadata: { reused: true },
    });
  });

  it('still compares a recorded hash when reuseUnkeyedOutputs is set', async () => {
    stubProvider(() => ({ values: ['new'] }));
    const node = createTextNode('text1', { output: 'old', outputKey: 'stale-key' });

    const result = await executeWorkflow({
      nodes: [node],
      edges: [],
      reuseUnkeyedOutputs: true,
    });

    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(result.reusedNodes).toEqual([]);
  });

  it('lets forceNodeIds win over reuseUnkeyedOutputs', async () => {
    stubProvider(() => ({ values: ['new'] }));
    const node = createTextNode('text1', { output: 'old' });

    const result = await executeWorkflow({
      nodes: [node],
      edges: [],
      reuseUnkeyedOutputs: true,
      forceNodeIds: ['text1'],
    });

    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(result.nodeOutputs.text1.out.value).toBe('new');
  });

  it('does not reuse a Replicate file URL that has probably expired', async () => {
    stubProvider(() => ({ values: ['https://fal.media/new.png'] }));
    const node = createImageNode('image1');
    const outputKey = hashRequest(await prepareNodeRequest(node, {}));
    const withOutput = (lastRunAt) => ({
      ...node,
      data: {
        ...node.data,
        output: 'https://replicate.delivery/pbxt/old.png',
        outputKey,
        lastRunAt,
      },
    });

    const fresh = await executeWorkflow({ nodes: [withOutput(Date.now())], edges: [] });
    expect(mockRunPrepared).not.toHaveBeenCalled();
    expect(fresh.reusedNodes).toEqual(['image1']);

    const expired = await executeWorkflow({
      nodes: [withOutput(Date.now() - 2 * 60 * 60 * 1000)],
      edges: [],
    });
    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(expired.reusedNodes).toEqual([]);
    expect(expired.nodeOutputs.image1.out.value).toBe('https://fal.media/new.png');
  });

  it('marks a node as started only once when it turns out it has to run', async () => {
    stubProvider(() => ({ values: ['new'] }));
    const onNodeStart = vi.fn();
    const node = createTextNode('text1', { output: 'old', outputKey: 'stale-key' });

    await executeWorkflow({ nodes: [node], edges: [], onNodeStart });

    expect(onNodeStart).toHaveBeenCalledTimes(1);
    expect(onNodeStart).toHaveBeenCalledWith(node);
  });

  describe('rerunWhenUnchanged', () => {
    it('generates everything again when every generation node was unchanged', async () => {
      stubProvider(() => ({ values: ['first'] }));
      const nodes = [createChipNode('chip'), createTextNode('a'), createImageNode('b')];
      const stored = await runAndStoreOutputs(nodes);
      mockRunPrepared.mockClear();
      stubProvider(() => ({ values: ['second'] }));

      const onNodeSkip = vi.fn();
      const onNodeComplete = vi.fn();
      const result = await executeWorkflow({
        nodes: stored,
        edges: [],
        rerunWhenUnchanged: true,
        onNodeSkip,
        onNodeComplete,
      });

      // First pass: both generation nodes are reported as reused...
      expect(onNodeSkip).toHaveBeenCalledWith(stored[1], 'reused');
      expect(onNodeSkip).toHaveBeenCalledWith(stored[2], 'reused');
      // ...then the run starts over without reuse; the chip keeps its result.
      expect(onNodeSkip).toHaveBeenCalledWith(stored[0], 'cached');
      expect(onNodeSkip).toHaveBeenCalledTimes(3);
      expect(mockRunPrepared).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(true);
      expect(result.reusedNodes).toEqual([]);
      expect(result.completedCount).toBe(3);
      expect(result.nodeOutputs.a.out.value).toBe('second');
      expect(result.nodeOutputs.b.out.value).toBe('second');
      expect(result.nodeOutputs.a.out.metadata).not.toHaveProperty('reused');
      // The chip completes once, the generation nodes only in the second pass.
      expect(onNodeComplete.mock.calls.map(([node]) => node.id).sort()).toEqual(['a', 'b', 'chip']);
    });

    it('saves a file once, with the new output, when everything is generated again', async () => {
      stubProvider(() => ({ values: ['https://fal.media/OLD.png'] }));
      routeInvoke({ download_and_save_file: '/saved.png' });
      const edges = [edge('image1', 'save1')];
      const nodes = [createImageNode('image1'), { id: 'save1', type: 'save-media', data: {} }];
      const stored = await runAndStoreOutputs(nodes, edges);
      mockInvoke.mockClear();
      stubProvider(() => ({ values: ['https://fal.media/NEW.png'] }));

      const result = await executeWorkflow({ nodes: stored, edges, rerunWhenUnchanged: true });

      expect(result.success).toBe(true);
      expect(invokeCalls('download_and_save_file').map((args) => args.url)).toEqual([
        'https://fal.media/NEW.png',
      ]);
      expect(result.completedCount).toBe(2);
    });

    it('still saves when the workflow is not generated again', async () => {
      stubProvider(echoProvider);
      routeInvoke({ download_and_save_file: '/saved.png' });
      const edges = [edge('image1', 'save1')];
      const stored = await runAndStoreOutputs(
        [createImageNode('image1'), { id: 'save1', type: 'save-media', data: {} }],
        edges
      );
      mockInvoke.mockClear();
      const edited = [{ ...stored[0], data: { ...stored[0].data, prompt: 'changed' } }, stored[1]];

      const result = await executeWorkflow({ nodes: edited, edges, rerunWhenUnchanged: true });

      expect(result.success).toBe(true);
      expect(invokeCalls('download_and_save_file').map((args) => args.url)).toEqual([
        'echo:changed',
      ]);
    });

    it('does not upload a media file twice when everything is generated again', async () => {
      useSettingsStore.setState({ replicateApiKey: 'r8_test' });
      stubProvider(() => ({ values: ['https://fal.media/one.png'] }));
      routeInvoke({
        replicate_upload_file: UPLOAD_RESPONSE,
        read_file_as_base64: 'data:image/png;base64,FILEDATA',
      });
      const edges = [edge('media1', 'image1')];
      const stored = await runAndStoreOutputs(
        [
          createMediaNode('media1', { mediaPath: '/local/path/photo.png' }),
          createImageNode('image1', { model: 'owner/image-model' }),
        ],
        edges
      );
      mockInvoke.mockClear();

      // The media node still has no upload recorded, as when app state lags the run.
      const result = await executeWorkflow({ nodes: stored, edges, rerunWhenUnchanged: true });

      expect(result.success).toBe(true);
      expect(invokeCalls('replicate_upload_file')).toHaveLength(1);
    });

    it('keeps reused outputs when at least one node really ran', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStoreOutputs([createTextNode('a'), createTextNode('b')]);
      mockRunPrepared.mockClear();
      const edited = [stored[0], { ...stored[1], data: { ...stored[1].data, prompt: 'changed' } }];

      const result = await executeWorkflow({
        nodes: edited,
        edges: [],
        rerunWhenUnchanged: true,
      });

      expect(mockRunPrepared).toHaveBeenCalledTimes(1);
      expect(result.reusedNodes).toEqual(['a']);
      expect(result.nodeOutputs.b.out.value).toBe('echo:changed');
    });

    it('runs once when nothing could be reused', async () => {
      stubProvider(echoProvider);

      const result = await executeWorkflow({
        nodes: [createTextNode('a'), createChipNode('chip')],
        edges: [],
        rerunWhenUnchanged: true,
      });

      expect(mockRunPrepared).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
      expect(result.reusedNodes).toEqual([]);
    });

    it('does not start over without the option', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStoreOutputs([createTextNode('a')]);
      mockRunPrepared.mockClear();

      const result = await executeWorkflow({ nodes: stored, edges: [] });

      expect(mockRunPrepared).not.toHaveBeenCalled();
      expect(result.reusedNodes).toEqual(['a']);
    });
  });
});

// =============================================================================
// Stopping
// =============================================================================

describe('executeWorkflow: stopping', () => {
  it('does not start anything when shouldStop is already true', async () => {
    const onNodeStart = vi.fn();
    const onNodeError = vi.fn();

    const result = await executeWorkflow({
      nodes: [createMediaNode('a')],
      edges: [],
      onNodeStart,
      onNodeError,
      shouldStop: () => true,
    });

    expect(result.success).toBe(false);
    expect(result.stopped).toBe(true);
    expect(result.error).toBe('Workflow stopped by user');
    expect(result.completedCount).toBe(0);
    expect(onNodeStart).not.toHaveBeenCalled();
    expect(onNodeError).not.toHaveBeenCalled();
  });

  it('does not start anything when the signal is already aborted', async () => {
    stubProvider(echoProvider);
    const controller = new AbortController();
    controller.abort();
    const onNodeStart = vi.fn();

    const result = await executeWorkflow({
      nodes: [createTextNode('a')],
      edges: [],
      onNodeStart,
      signal: controller.signal,
    });

    expect(result).toMatchObject({ success: false, stopped: true, error: STOPPED_MESSAGE });
    expect(onNodeStart).not.toHaveBeenCalled();
    expect(mockRunPrepared).not.toHaveBeenCalled();
  });

  it('stops the run when the signal aborts mid-generation, without reporting a failure', async () => {
    stubProvider(hangUntilAborted);
    const controller = new AbortController();
    const onNodeStart = vi.fn();
    const onNodeComplete = vi.fn();
    const onNodeError = vi.fn();
    const onNodeSkip = vi.fn();
    const nodes = [createTextNode('a'), createDisplayTextNode('after')];

    const run = executeWorkflow({
      nodes,
      edges: [edge('a', 'after')],
      signal: controller.signal,
      onNodeStart,
      onNodeComplete,
      onNodeError,
      onNodeSkip,
    });

    await vi.waitFor(() => expect(mockRunPrepared).toHaveBeenCalledTimes(1));
    controller.abort();
    const result = await run;

    expect(result.success).toBe(false);
    expect(result.stopped).toBe(true);
    expect(result.error).toBe(STOPPED_MESSAGE);
    expect(result.errors).toEqual([]);
    expect(result.completedCount).toBe(0);
    expect(result.nodeOutputs).toEqual({});

    expect(onNodeError).not.toHaveBeenCalled();
    expect(onNodeComplete).not.toHaveBeenCalled();
    expect(onNodeSkip).toHaveBeenCalledTimes(1);
    expect(onNodeSkip).toHaveBeenCalledWith(nodes[0], 'stopped');
    // The next layer never starts.
    expect(onNodeStart.mock.calls.map(([node]) => node.id)).toEqual(['a']);
  });

  it('keeps outputs that finished before the stop', async () => {
    stubProvider((prepared, hooks) =>
      promptOf(prepared) === 'quick' ? { values: ['done'] } : hangUntilAborted(prepared, hooks)
    );
    const controller = new AbortController();
    const onNodeComplete = vi.fn();
    const onNodeSkip = vi.fn();
    const onNodeError = vi.fn();

    const run = executeWorkflow({
      nodes: [createTextNode('quick', { prompt: 'quick' }), createTextNode('slow')],
      edges: [],
      signal: controller.signal,
      onNodeComplete,
      onNodeSkip,
      onNodeError,
    });

    await vi.waitFor(() => expect(onNodeComplete).toHaveBeenCalledTimes(1));
    controller.abort();
    const result = await run;

    expect(result.stopped).toBe(true);
    expect(result.success).toBe(false);
    expect(result.completedCount).toBe(1);
    expect(result.nodeOutputs.quick.out.value).toBe('done');
    expect(result.nodeOutputs.slow).toBeUndefined();
    expect(onNodeSkip.mock.calls.map(([node, reason]) => [node.id, reason])).toEqual([
      ['slow', 'stopped'],
    ]);
    expect(onNodeError).not.toHaveBeenCalled();
  });

  it('discards a result that arrives after the stop', async () => {
    const controller = new AbortController();
    stubProvider(() => {
      // The provider ignores the abort and answers anyway.
      controller.abort();
      return { values: ['too late'] };
    });
    const onNodeComplete = vi.fn();
    const onNodeSkip = vi.fn();
    const node = createTextNode('a');

    const result = await executeWorkflow({
      nodes: [node],
      edges: [],
      signal: controller.signal,
      onNodeComplete,
      onNodeSkip,
    });

    expect(result.stopped).toBe(true);
    expect(result.nodeOutputs).toEqual({});
    expect(onNodeComplete).not.toHaveBeenCalled();
    expect(onNodeSkip).toHaveBeenCalledWith(node, 'stopped');
  });

  it('treats an error thrown while stopping as a stop, not a failure', async () => {
    const controller = new AbortController();
    stubProvider(() => {
      controller.abort();
      throw new Error('socket closed');
    });
    const onNodeError = vi.fn();
    const onNodeSkip = vi.fn();
    const node = createTextNode('a');

    const result = await executeWorkflow({
      nodes: [node],
      edges: [],
      signal: controller.signal,
      onNodeError,
      onNodeSkip,
    });

    expect(result).toMatchObject({ success: false, stopped: true, error: STOPPED_MESSAGE });
    expect(result.errors).toEqual([]);
    expect(onNodeError).not.toHaveBeenCalled();
    expect(onNodeSkip).toHaveBeenCalledWith(node, 'stopped');
  });

  it('stops between layers when shouldStop turns true', async () => {
    stubProvider(echoProvider);
    let stop = false;
    const onNodeStart = vi.fn();
    const nodes = [createChipNode('first'), createDisplayTextNode('second')];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('first', 'second')],
      shouldStop: () => stop,
      onNodeStart,
      onNodeComplete: () => {
        stop = true;
      },
    });

    expect(result.stopped).toBe(true);
    expect(result.success).toBe(false);
    expect(result.error).toBe(STOPPED_MESSAGE);
    expect(result.completedCount).toBe(1);
    expect(result.nodeOutputs.first).toBeDefined();
    expect(result.nodeOutputs.second).toBeUndefined();
    expect(onNodeStart.mock.calls.map(([node]) => node.id)).toEqual(['first']);
  });

  it('does not flag a normal run as stopped', async () => {
    stubProvider(echoProvider);

    const result = await executeWorkflow({
      nodes: [createTextNode('a')],
      edges: [],
      signal: new AbortController().signal,
    });

    expect(result.success).toBe(true);
    expect(result.stopped).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(result).not.toHaveProperty('errors');
  });
});

// =============================================================================
// Streaming text
// =============================================================================

describe('executeWorkflow: onNodePartial', () => {
  it('forwards streamed text of a text node', async () => {
    stubProvider((_prepared, hooks) => {
      hooks.onPartialText('Hel');
      hooks.onPartialText('Hello');
      return { values: ['Hello'] };
    });
    const onNodePartial = vi.fn();
    const node = createTextNode('text1');

    const result = await executeWorkflow({ nodes: [node], edges: [], onNodePartial });

    expect(onNodePartial.mock.calls).toEqual([
      [node, 'Hel'],
      [node, 'Hello'],
    ]);
    expect(result.nodeOutputs.text1.out.value).toBe('Hello');
  });

  it('attributes partial text to the right node when several stream at once', async () => {
    stubProvider((prepared, hooks) => {
      hooks.onPartialText(`partial ${promptOf(prepared)}`);
      return { values: ['done'] };
    });
    const onNodePartial = vi.fn();

    await executeWorkflow({
      nodes: [createTextNode('a', { prompt: 'A' }), createTextNode('b', { prompt: 'B' })],
      edges: [],
      onNodePartial,
    });

    expect(onNodePartial).toHaveBeenCalledTimes(2);
    expect(onNodePartial).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'partial A');
    expect(onNodePartial).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }), 'partial B');
  });

  it('does not ask for partial text when no onNodePartial is given', async () => {
    stubProvider(() => ({ values: ['ok'] }));

    await executeWorkflow({ nodes: [createTextNode('text1')], edges: [] });

    expect(mockRunPrepared.mock.calls[0][1].onPartialText).toBeUndefined();
  });

  it('does not ask for partial text for media nodes', async () => {
    stubProvider(() => ({ values: ['https://fal.media/a.png'] }));
    const onNodePartial = vi.fn();

    await executeWorkflow({
      nodes: [createImageNode('image1'), createVideoNode('video1')],
      edges: [],
      onNodePartial,
    });

    expect(mockRunPrepared).toHaveBeenCalledTimes(2);
    for (const [, hooks] of mockRunPrepared.mock.calls) {
      expect(hooks.onPartialText).toBeUndefined();
    }
    expect(onNodePartial).not.toHaveBeenCalled();
  });
});

// =============================================================================
// Errors
// =============================================================================

describe('executeWorkflow: errors and continueOnError', () => {
  it('stops after the failing layer by default', async () => {
    stubProvider((prepared) => {
      if (promptOf(prepared) === 'fail') throw new Error('provider exploded');
      return { values: ['ok'] };
    });
    const onNodeStart = vi.fn();
    const onNodeError = vi.fn();
    const nodes = [
      createTextNode('bad', { prompt: 'fail' }),
      createTextNode('good', { prompt: 'fine' }),
      createDisplayTextNode('later'),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('good', 'later')],
      onNodeStart,
      onNodeError,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('provider exploded');
    expect(result.errors).toHaveLength(1);
    expect(result.stopped).toBeUndefined();
    expect(onNodeError).toHaveBeenCalledTimes(1);
    expect(onNodeError).toHaveBeenCalledWith(nodes[0], expect.any(Error));
    // The sibling in the same layer still finished; the next layer never started.
    expect(result.nodeOutputs.good.out.value).toBe('ok');
    expect(onNodeStart.mock.calls.map(([node]) => node.id)).toEqual(['bad', 'good']);
  });

  it('continues with later layers when continueOnError is enabled', async () => {
    stubProvider((prepared) => {
      if (promptOf(prepared) === 'fail') throw new Error('provider exploded');
      return { values: ['ok'] };
    });
    const onNodeComplete = vi.fn();
    const onNodeError = vi.fn();
    const nodes = [
      createTextNode('bad', { prompt: 'fail' }),
      createTextNode('good', { prompt: 'fine' }),
      createDisplayTextNode('later'),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('good', 'later')],
      continueOnError: true,
      onNodeComplete,
      onNodeError,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('provider exploded');
    expect(result.errors).toHaveLength(1);
    expect(onNodeError).toHaveBeenCalledTimes(1);
    expect(onNodeComplete.mock.calls.map(([node]) => node.id)).toEqual(['good', 'later']);
    expect(result.nodeOutputs.later).toEqual({ received: true });
    expect(result.nodeOutputs.bad).toBeUndefined();
    expect(result.completedCount).toBe(2);
  });

  it('collects every error and reports the first one', async () => {
    const onNodeError = vi.fn();
    const nodes = [
      createTextNode('text1', { prompt: '' }),
      createUpscalerNode('up1', { imageUrl: '' }),
      createMediaNode('media1', { mediaPath: 'https://example.com/a.png' }),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [],
      continueOnError: true,
      onNodeError,
    });

    expect(result.success).toBe(false);
    expect(onNodeError).toHaveBeenCalledTimes(2);
    expect(result.errors.map((error) => error.message)).toEqual([
      'No prompt provided',
      'Upscaler: connect an image or provide an image URL.',
    ]);
    expect(result.error).toBe('No prompt provided');
    expect(result.nodeOutputs.media1).toBeDefined();
  });

  it('runs a node downstream of a failed node without that input', async () => {
    stubProvider((prepared) => {
      if (promptOf(prepared) === 'fail') throw new Error('provider exploded');
      return echoProvider(prepared);
    });
    const nodes = [
      createTextNode('bad', { prompt: 'fail' }),
      createTextNode('down', { prompt: 'own prompt' }),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('bad', 'down')],
      continueOnError: true,
    });

    expect(result.success).toBe(false);
    expect(result.nodeOutputs.down.out.value).toBe('echo:own prompt');
  });

  it('reports a node that cannot be prepared without calling a provider', async () => {
    stubProvider(echoProvider);
    const onNodeError = vi.fn();
    const node = createTextNode('text1', { prompt: '' });

    const result = await executeWorkflow({ nodes: [node], edges: [], onNodeError });

    expect(result.success).toBe(false);
    expect(result.error).toBe('No prompt provided');
    expect(onNodeError).toHaveBeenCalledWith(
      node,
      expect.objectContaining({ message: 'No prompt provided' })
    );
    expect(mockRunPrepared).not.toHaveBeenCalled();
  });

  it('turns non-Error rejections into readable errors', async () => {
    stubProvider(() => {
      throw { message: 'Replicate quota exceeded' };
    });
    const onNodeError = vi.fn();

    const result = await executeWorkflow({
      nodes: [createTextNode('text1')],
      edges: [],
      onNodeError,
    });

    expect(result.error).toBe('Replicate quota exceeded');
    const [, error] = onNodeError.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('Replicate quota exceeded');
  });
});

// =============================================================================
// Media node
// =============================================================================

describe('executeWorkflow: media node', () => {
  const runWithReplicate = (media, callbacks = {}) => {
    stubProvider(echoProvider);
    return executeWorkflow({
      nodes: [...media, createVideoNode('consumer', { model: 'owner/video-model' })],
      edges: media.map((node) => edge(node.id, 'consumer')),
      ...callbacks,
    });
  };

  it('keeps an unconnected file local even when another node uses Replicate', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({ read_file_as_base64: 'data:image/png;base64,FILEDATA' });
    stubProvider(echoProvider);

    const result = await executeWorkflow({
      nodes: [createMediaNode('media1'), createImageNode('image1', { model: 'owner/image-model' })],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(invokeCalls('replicate_upload_file')).toEqual([]);
    expect(result.nodeOutputs.media1.out.value).toBe('/tmp/image.png');
  });

  it('provides a local file to fal.ai without uploading it to Replicate', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({ read_file_as_base64: 'data:image/png;base64,FILEDATA' });
    stubProvider(echoProvider);

    const result = await executeWorkflow({
      nodes: [createMediaNode('media1'), createImageNode('image1')],
      edges: [edge('media1', 'image1')],
    });

    expect(result.success).toBe(true);
    expect(invokeCalls('replicate_upload_file')).toEqual([]);
    expect(mockRunPrepared.mock.calls[0][0].input.image_url).toBe('data:image/png;base64,FILEDATA');
  });

  it('uploads a local file to Replicate and reports the upload through onNodeDataPatch', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({ replicate_upload_file: UPLOAD_RESPONSE });
    const onNodeDataPatch = vi.fn();
    const node = createMediaNode('media1', { mediaPath: '/local/path/photo.png' });

    const result = await runWithReplicate([node], { onNodeDataPatch });

    expect(invokeCalls('replicate_upload_file')).toEqual([
      { filePath: '/local/path/photo.png', filename: 'photo.png', contentType: 'image/png' },
    ]);
    expect(onNodeDataPatch).toHaveBeenCalledTimes(1);
    expect(onNodeDataPatch).toHaveBeenCalledWith(node, {
      replicateFileId: 'file-123',
      replicateUrl: 'https://api.replicate.com/v1/files/file-123',
      replicateExpiresAt: '2099-01-01T00:00:00Z',
      uploadedMediaPath: '/local/path/photo.png',
    });
    expect(result.success).toBe(true);
    expect(result.nodeOutputs.media1.out).toMatchObject({
      type: 'image',
      value: 'https://api.replicate.com/v1/files/file-123',
      metadata: { isReplicateUrl: true, localPath: '/local/path/photo.png' },
    });
  });

  it('uploads video and audio files with their content type', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({ replicate_upload_file: UPLOAD_RESPONSE });

    const result = await runWithReplicate([
      createMediaNode('video1', { mediaType: 'video', mediaPath: '/clips/clip.mp4' }),
      createMediaNode('audio1', { mediaType: 'audio', mediaPath: '/sounds/voice.wav' }),
    ]);

    expect(result.success).toBe(true);

    expect(invokeCalls('replicate_upload_file')).toEqual([
      { filePath: '/clips/clip.mp4', filename: 'clip.mp4', contentType: 'video/mp4' },
      { filePath: '/sounds/voice.wav', filename: 'voice.wav', contentType: 'audio/wav' },
    ]);
  });

  it('reuses a valid earlier upload', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({});
    useMediaPreviewStore.getState().setPreview('media1', 'data:image/png;base64,PREVIEW');
    const onNodeDataPatch = vi.fn();
    const node = createMediaNode('media1', {
      mediaPath: '/local/path/photo.png',
      replicateUrl: 'https://api.replicate.com/v1/files/earlier',
      replicateExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      uploadedMediaPath: '/local/path/photo.png',
    });

    const result = await executeWorkflow({ nodes: [node], edges: [], onNodeDataPatch });

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(onNodeDataPatch).not.toHaveBeenCalled();
    expect(result.nodeOutputs.media1.out).toEqual({
      type: 'image',
      value: 'https://api.replicate.com/v1/files/earlier',
      portableValue: 'data:image/png;base64,PREVIEW',
      metadata: { isReplicateUrl: true, localPath: '/local/path/photo.png' },
    });
  });

  it('uploads again when the earlier upload was for a different file', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({ replicate_upload_file: UPLOAD_RESPONSE });
    const onNodeDataPatch = vi.fn();
    const node = createMediaNode('media1', {
      mediaPath: '/local/path/new.png',
      replicateUrl: 'https://api.replicate.com/v1/files/earlier',
      uploadedMediaPath: '/local/path/old.png',
    });

    const result = await runWithReplicate([node], { onNodeDataPatch });

    expect(invokeCalls('replicate_upload_file')).toHaveLength(1);
    expect(onNodeDataPatch).toHaveBeenCalledWith(
      node,
      expect.objectContaining({
        replicateUrl: 'https://api.replicate.com/v1/files/file-123',
        uploadedMediaPath: '/local/path/new.png',
      })
    );
    expect(result.nodeOutputs.media1.out.value).toBe('https://api.replicate.com/v1/files/file-123');
  });

  it('uploads again when the earlier upload has expired', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({ replicate_upload_file: UPLOAD_RESPONSE });
    const onNodeDataPatch = vi.fn();
    const node = createMediaNode('media1', {
      mediaPath: '/local/path/photo.png',
      replicateUrl: 'https://api.replicate.com/v1/files/earlier',
      replicateExpiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
      uploadedMediaPath: '/local/path/photo.png',
    });

    const result = await runWithReplicate([node], { onNodeDataPatch });

    expect(onNodeDataPatch).toHaveBeenCalledTimes(1);
    expect(result.nodeOutputs.media1.out.value).toBe('https://api.replicate.com/v1/files/file-123');
  });

  it('publishes the local file as a data URL when there is no Replicate key', async () => {
    routeInvoke({ read_file_as_base64: 'data:image/png;base64,FILEDATA' });
    const onNodeDataPatch = vi.fn();
    const node = createMediaNode('media1', { mediaPath: '/local/path/photo.png' });

    const result = await executeWorkflow({ nodes: [node], edges: [], onNodeDataPatch });

    expect(invokeCalls('replicate_upload_file')).toHaveLength(0);
    expect(invokeCalls('read_file_as_base64')).toEqual([{ filePath: '/local/path/photo.png' }]);
    expect(onNodeDataPatch).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.nodeOutputs.media1.out).toEqual({
      type: 'image',
      value: '/local/path/photo.png',
      portableValue: 'data:image/png;base64,FILEDATA',
      metadata: { isReplicateUrl: false, localPath: '/local/path/photo.png' },
    });
  });

  it('drops a stale upload when there is no Replicate key to renew it', async () => {
    routeInvoke({ read_file_as_base64: 'data:image/png;base64,FILEDATA' });
    const node = createMediaNode('media1', {
      mediaPath: '/local/path/photo.png',
      replicateUrl: 'https://api.replicate.com/v1/files/earlier',
      replicateExpiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
      uploadedMediaPath: '/local/path/photo.png',
    });

    const result = await executeWorkflow({ nodes: [node], edges: [] });

    expect(result.nodeOutputs.media1.out).toMatchObject({
      value: '/local/path/photo.png',
      portableValue: 'data:image/png;base64,FILEDATA',
      metadata: { isReplicateUrl: false },
    });
  });

  it('reads an uploaded file when another provider consumes it', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    stubProvider(() => ({ values: ['https://fal.media/out.png'] }));
    routeInvoke({ read_file_as_base64: 'data:image/png;base64,FILEDATA' });
    const media = createMediaNode('media1', {
      mediaPath: '/local/path/photo.png',
      replicateUrl: 'https://api.replicate.com/v1/files/earlier',
      replicateExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      uploadedMediaPath: '/local/path/photo.png',
    });

    // No preview loaded; the consumer runs on fal.ai, which cannot read Replicate file URLs.
    const result = await executeWorkflow({
      nodes: [media, createImageNode('image1')],
      edges: [edge('media1', 'image1')],
    });

    expect(result.nodeOutputs.media1.out).toMatchObject({
      value: 'https://api.replicate.com/v1/files/earlier',
      portableValue: 'data:image/png;base64,FILEDATA',
    });
    expect(mockRunPrepared.mock.calls[0][0].input.image_url).toBe('data:image/png;base64,FILEDATA');
  });

  it('does not read an uploaded file that nothing else needs', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({});
    const media = createMediaNode('media1', {
      mediaPath: '/local/path/photo.png',
      replicateUrl: 'https://api.replicate.com/v1/files/earlier',
      replicateExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      uploadedMediaPath: '/local/path/photo.png',
    });

    const result = await executeWorkflow({ nodes: [media], edges: [] });

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(result.nodeOutputs.media1.out).not.toHaveProperty('portableValue');
  });

  it('ignores a leftover upload when the media is a URL', async () => {
    routeInvoke({});
    const media = createMediaNode('media1', {
      mediaPath: 'https://example.com/photo.png',
      replicateUrl: 'https://api.replicate.com/v1/files/earlier',
    });

    const result = await executeWorkflow({ nodes: [media], edges: [] });

    expect(result.nodeOutputs.media1.out).toMatchObject({
      value: 'https://example.com/photo.png',
      metadata: { isReplicateUrl: false },
    });
  });

  it('prefers the preview the node already loaded over reading the file again', async () => {
    routeInvoke({});
    useMediaPreviewStore.getState().setPreview('media1', 'data:image/png;base64,PREVIEW');

    const result = await executeWorkflow({
      nodes: [createMediaNode('media1', { mediaPath: '/local/path/photo.png' })],
      edges: [],
    });

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(result.nodeOutputs.media1.out.portableValue).toBe('data:image/png;base64,PREVIEW');
  });

  it('still completes when the upload fails', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({
      replicate_upload_file: () => {
        throw new Error('413 file too large');
      },
      read_file_as_base64: 'data:image/png;base64,FILEDATA',
    });
    const onNodeDataPatch = vi.fn();
    const onNodeError = vi.fn();

    const result = await runWithReplicate(
      [createMediaNode('media1', { mediaPath: '/local/path/photo.png' })],
      { onNodeDataPatch, onNodeError }
    );

    expect(invokeCalls('replicate_upload_file')).toHaveLength(1);

    expect(result.success).toBe(true);
    expect(onNodeError).not.toHaveBeenCalled();
    expect(onNodeDataPatch).not.toHaveBeenCalled();
    expect(result.nodeOutputs.media1.out).toEqual({
      type: 'image',
      value: '/local/path/photo.png',
      portableValue: 'data:image/png;base64,FILEDATA',
      metadata: { isReplicateUrl: false, localPath: '/local/path/photo.png' },
    });
  });

  it('publishes no portable value when the local file cannot be read', async () => {
    routeInvoke({
      read_file_as_base64: () => {
        throw new Error('file not found');
      },
    });

    const result = await executeWorkflow({
      nodes: [createMediaNode('media1', { mediaPath: '/missing/photo.png' })],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.media1.out).toEqual({
      type: 'image',
      value: '/missing/photo.png',
      metadata: { isReplicateUrl: false, localPath: '/missing/photo.png' },
    });
  });

  it('passes http and data URLs through without uploading', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({});
    const onNodeDataPatch = vi.fn();

    const result = await executeWorkflow({
      nodes: [
        createMediaNode('remote', { mediaPath: 'https://example.com/photo.png' }),
        createMediaNode('inline', { mediaPath: 'data:image/png;base64,INLINE' }),
      ],
      edges: [],
      onNodeDataPatch,
    });

    expect(mockInvoke).not.toHaveBeenCalled();
    expect(onNodeDataPatch).not.toHaveBeenCalled();
    expect(result.nodeOutputs.remote.out).toEqual({
      type: 'image',
      value: 'https://example.com/photo.png',
      portableValue: 'https://example.com/photo.png',
      metadata: { isReplicateUrl: false, localPath: 'https://example.com/photo.png' },
    });
    expect(result.nodeOutputs.inline.out).toMatchObject({
      value: 'data:image/png;base64,INLINE',
      portableValue: 'data:image/png;base64,INLINE',
    });
  });

  it('publishes the handle type of its media type', async () => {
    const result = await executeWorkflow({
      nodes: [
        createMediaNode('image1', { mediaType: 'image', mediaPath: 'https://example.com/a.png' }),
        createMediaNode('video1', { mediaType: 'video', mediaPath: 'https://example.com/a.mp4' }),
        createMediaNode('audio1', { mediaType: 'audio', mediaPath: 'https://example.com/a.mp3' }),
        createMediaNode('default1', {
          mediaType: undefined,
          mediaPath: 'https://example.com/b.png',
        }),
      ],
      edges: [],
    });

    expect(result.nodeOutputs.image1.out.type).toBe('image');
    expect(result.nodeOutputs.video1.out.type).toBe('video');
    expect(result.nodeOutputs.audio1.out.type).toBe('audio');
    expect(result.nodeOutputs.default1.out.type).toBe('image');
  });

  it('completes an empty media node', async () => {
    const result = await executeWorkflow({
      nodes: [createMediaNode('media1', { mediaPath: '' })],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(result.nodeOutputs.media1.out).toEqual({
      type: 'image',
      value: '',
      metadata: { isReplicateUrl: false, localPath: '' },
    });
  });

  it('gives Replicate consumers the Replicate URL and other providers the portable value', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    // No schema available for the Replicate model: basic field names are used.
    routeInvoke({
      replicate_get_model: () => {
        throw new Error('schema unavailable');
      },
    });
    stubProvider(() => ({ values: ['https://example.com/result.png'] }));
    useMediaPreviewStore.getState().setPreview('media1', 'data:image/png;base64,PREVIEW');
    const nodes = [
      createMediaNode('media1', {
        mediaPath: '/local/path/photo.png',
        replicateUrl: 'https://api.replicate.com/v1/files/earlier',
        replicateExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        uploadedMediaPath: '/local/path/photo.png',
      }),
      createUpscalerNode('on-replicate', { model: 'owner/upscaler', imageUrl: '' }),
      createUpscalerNode('on-fal', { imageUrl: '' }),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('media1', 'on-replicate'), edge('media1', 'on-fal')],
    });

    expect(result.success).toBe(true);
    const requests = Object.fromEntries(
      mockRunPrepared.mock.calls.map(([prepared]) => [prepared.provider, prepared])
    );
    expect(requests.replicate.input).toEqual({
      image: 'https://api.replicate.com/v1/files/earlier',
    });
    expect(requests.fal.input).toEqual({ image_url: 'data:image/png;base64,PREVIEW' });
  });

  it('feeds a local file to a non-Replicate consumer as a data URL', async () => {
    routeInvoke({ read_file_as_base64: 'data:image/png;base64,FILEDATA' });
    stubProvider(() => ({ values: ['A photo of a cat.'] }));
    const nodes = [
      createMediaNode('media1', { mediaPath: '/local/path/photo.png' }),
      createTextNode('describe', { prompt: 'What is this?' }),
    ];

    const result = await executeWorkflow({ nodes, edges: [edge('media1', 'describe')] });

    expect(result.success).toBe(true);
    expect(mockRunPrepared.mock.calls[0][0].chat.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,FILEDATA' } },
        ],
      },
    ]);
  });
});

// =============================================================================
// Chips
// =============================================================================

describe('executeWorkflow: chip nodes', () => {
  it('publishes the chip content with its id', async () => {
    const result = await executeWorkflow({
      nodes: [createChipNode('chip1', { content: 'my chip value', chipId: 'CHARACTER' })],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.chip1).toEqual({
      out: { type: 'text', value: 'my chip value', chipId: 'CHARACTER', isChip: true },
    });
  });

  it('derives the chip id from the node id when the chip has none', async () => {
    const result = await executeWorkflow({
      nodes: [
        createChipNode('chip1', { content: 'value', chipId: undefined }),
        createChipNode('chip-node-1234567', { chipId: '' }),
        { id: 'minimal', type: 'chip', data: {} },
      ],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.chip1.out.chipId).toBe('CHIP1');
    expect(result.nodeOutputs.chip1.out.chipId).toBe(getEffectiveChipId('chip1', undefined));
    // Non-alphanumeric characters are dropped, the rest is cut to 8 and upper-cased.
    expect(result.nodeOutputs['chip-node-1234567'].out.chipId).toBe('CHIPNODE');
    expect(result.nodeOutputs.minimal.out).toEqual({
      type: 'text',
      value: '',
      chipId: 'MINIMAL',
      isChip: true,
    });
  });

  it('handles a chip with empty content', async () => {
    const result = await executeWorkflow({
      nodes: [createChipNode('chip1', { content: '', chipId: 'EMPTY_CHIP' })],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.chip1.out.value).toBe('');
  });

  it('keeps the outputs of several chips apart', async () => {
    const result = await executeWorkflow({
      nodes: [
        createChipNode('chip1', { content: 'first', chipId: 'A' }),
        createChipNode('chip2', { content: 'second', chipId: 'B' }),
        createChipNode('chip3', { content: 'third', chipId: 'C' }),
      ],
      edges: [],
    });

    expect(result.nodeOutputs.chip1.out).toMatchObject({ value: 'first', chipId: 'A' });
    expect(result.nodeOutputs.chip2.out).toMatchObject({ value: 'second', chipId: 'B' });
    expect(result.nodeOutputs.chip3.out).toMatchObject({ value: 'third', chipId: 'C' });
  });

  it('fills the placeholder of a connected chip, using the derived id', async () => {
    stubProvider(echoProvider);
    const nodes = [
      createChipNode('chip-abc', { content: 'a red fox', chipId: undefined }),
      createChipNode('named', { content: 'in the snow', chipId: 'SCENE' }),
      createTextNode('text1', { prompt: 'Describe __CHIPABC__ __scene__' }),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('chip-abc', 'text1'), edge('named', 'text1')],
    });

    expect(result.success).toBe(true);
    expect(promptOf(mockRunPrepared.mock.calls[0][0])).toBe('Describe a red fox in the snow');
  });

  it('does not let a connected chip replace the prompt', async () => {
    stubProvider(echoProvider);
    const nodes = [
      createChipNode('chip1', { content: 'chip text', chipId: 'UNUSED' }),
      createImageNode('image1', { prompt: 'own prompt' }),
    ];

    await executeWorkflow({ nodes, edges: [edge('chip1', 'image1')] });

    expect(mockRunPrepared.mock.calls[0][0].input).toEqual({ prompt: 'own prompt' });
  });

  it('changes the request hash of the consumer when the chip content changes', async () => {
    stubProvider(echoProvider);
    const nodes = [
      createChipNode('chip1', { content: 'a red fox', chipId: 'ANIMAL' }),
      createTextNode('text1', { prompt: 'Describe __ANIMAL__' }),
    ];
    const edges = [edge('chip1', 'text1')];
    const stored = await runAndStoreOutputs(nodes, edges);
    mockRunPrepared.mockClear();

    const unchanged = await executeWorkflow({ nodes: stored, edges });
    expect(unchanged.reusedNodes).toEqual(['text1']);
    expect(mockRunPrepared).not.toHaveBeenCalled();

    const edited = [
      { ...stored[0], data: { ...stored[0].data, content: 'a blue whale' } },
      stored[1],
    ];
    const changed = await executeWorkflow({ nodes: edited, edges });
    expect(changed.reusedNodes).toEqual([]);
    expect(changed.nodeOutputs.text1.out.value).toBe('echo:Describe a blue whale');
  });
});

// =============================================================================
// Other passive nodes
// =============================================================================

describe('executeWorkflow: display, markdown, save-media and unknown nodes', () => {
  it('display-text and markdown nodes only receive input', async () => {
    const result = await executeWorkflow({
      nodes: [
        createDisplayTextNode('display1'),
        createMarkdownNode('md1', { content: '# Header\n\n**Bold** and *italic*\n\n- List item' }),
      ],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.display1).toEqual({ received: true });
    expect(result.nodeOutputs.md1).toEqual({ received: true });
  });

  it('runs a chain of display-text nodes', async () => {
    const result = await executeWorkflow({
      nodes: [
        createDisplayTextNode('d1'),
        createDisplayTextNode('d2'),
        createDisplayTextNode('d3'),
      ],
      edges: [edge('d1', 'd2'), edge('d2', 'd3')],
    });

    expect(result.success).toBe(true);
    expect(result.completedCount).toBe(3);
  });

  it('passes unknown node types through', async () => {
    const result = await executeWorkflow({
      nodes: [
        { id: 'unknown1', type: 'unknown-type', data: {} },
        { id: 'group1', type: 'group', data: {} },
      ],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.unknown1).toEqual({ passthrough: true });
    expect(result.nodeOutputs.group1).toEqual({ passthrough: true });
  });

  it('save-media fails without a URL', async () => {
    const onNodeError = vi.fn();

    const result = await executeWorkflow({
      nodes: [{ id: 'save1', type: 'save-media', data: {} }],
      edges: [],
      onNodeError,
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('No file URL to save. Connect a media output or enter a URL.');
    expect(onNodeError).toHaveBeenCalledTimes(1);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('save-media downloads the connected output', async () => {
    stubProvider(() => ({ values: ['https://fal.media/result.png'] }));
    routeInvoke({ download_and_save_file: '/Users/me/Downloads/noder/result.png' });
    const nodes = [
      createImageNode('image1'),
      {
        id: 'save1',
        type: 'save-media',
        data: { url: 'https://example.com/ignored.png', filename: ' result.png ' },
      },
    ];

    const result = await executeWorkflow({ nodes, edges: [edge('image1', 'save1')] });

    expect(result.success).toBe(true);
    expect(invokeCalls('download_and_save_file')).toEqual([
      { url: 'https://fal.media/result.png', filename: 'result.png', destinationFolder: null },
    ]);
    expect(result.nodeOutputs.save1['success-out']).toMatchObject({
      type: 'text',
      value: '/Users/me/Downloads/noder/result.png',
      success: true,
    });
    expect(Number.isNaN(Date.parse(result.nodeOutputs.save1['success-out'].timestamp))).toBe(false);
  });

  it('save-media uses its own URL and folder when nothing is connected', async () => {
    routeInvoke({ download_and_save_file: '/exports/photo.png' });

    const result = await executeWorkflow({
      nodes: [
        {
          id: 'save1',
          type: 'save-media',
          data: { url: ' https://example.com/photo.png ', destinationFolder: ' /exports ' },
        },
      ],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(invokeCalls('download_and_save_file')).toEqual([
      { url: 'https://example.com/photo.png', filename: null, destinationFolder: '/exports' },
    ]);
  });

  it('save-media reports a failed download', async () => {
    routeInvoke({
      download_and_save_file: () => {
        throw 'HTTP 404';
      },
    });

    const result = await executeWorkflow({
      nodes: [{ id: 'save1', type: 'save-media', data: { url: 'https://example.com/gone.png' } }],
      edges: [],
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Failed to save file: HTTP 404');
  });
});

// =============================================================================
// Skipping, cached outputs, progress, result
// =============================================================================

describe('executeWorkflow: skipping, progress and result', () => {
  it('skips nodes that already have an output and keeps that output', async () => {
    const nodes = [
      createMediaNode('a', { mediaPath: 'https://example.com/a.png' }),
      createMediaNode('b', { mediaPath: 'https://example.com/b.png' }),
    ];
    const onNodeStart = vi.fn();
    const onNodeComplete = vi.fn();
    const onNodeSkip = vi.fn();

    const result = await executeWorkflow({
      nodes,
      edges: [],
      onNodeStart,
      onNodeComplete,
      onNodeSkip,
      initialNodeOutputs: {
        a: { out: { type: 'image', value: 'cached-output' } },
      },
    });

    expect(onNodeSkip).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 'cached');
    expect(onNodeStart).toHaveBeenCalledTimes(1);
    expect(onNodeComplete).toHaveBeenCalledTimes(1);
    expect(result.nodeOutputs.a.out.value).toBe('cached-output');
    expect(Object.keys(result.nodeOutputs)).toEqual(expect.arrayContaining(['a', 'b']));
    expect(result.completedCount).toBe(2);
    expect(result.reusedNodes).toEqual([]);
  });

  it('feeds a cached output to the nodes after it', async () => {
    stubProvider(echoProvider);
    const nodes = [createTextNode('up'), createTextNode('down')];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('up', 'down')],
      initialNodeOutputs: { up: { out: { type: 'text', value: 'from an earlier run' } } },
    });

    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(result.nodeOutputs.down.out.value).toBe('echo:from an earlier run');
  });

  it('does not change the initialNodeOutputs object', async () => {
    const initialNodeOutputs = { a: { out: { type: 'text', value: 'cached' } } };

    await executeWorkflow({
      nodes: [createChipNode('a'), createChipNode('b')],
      edges: [],
      initialNodeOutputs,
    });

    expect(Object.keys(initialNodeOutputs)).toEqual(['a']);
  });

  it('skips explicit node ids without executing them', async () => {
    const nodes = [createChipNode('a'), createChipNode('b'), createChipNode('c')];
    const onNodeStart = vi.fn();
    const onNodeSkip = vi.fn();

    const result = await executeWorkflow({
      nodes,
      edges: [],
      onNodeStart,
      onNodeSkip,
      skipNodeIds: ['b', 'c'],
    });

    expect(onNodeSkip.mock.calls.map(([node, reason]) => [node.id, reason])).toEqual([
      ['b', 'skipped'],
      ['c', 'skipped'],
    ]);
    expect(onNodeStart).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(result.skippedNodes).toEqual(['b', 'c']);
    expect(result.nodeOutputs.b).toBeUndefined();
    expect(result.completedCount).toBe(1);
  });

  it('reports progress after every finished node', async () => {
    const onProgress = vi.fn();

    await executeWorkflow({
      nodes: [createChipNode('a'), createChipNode('b'), createChipNode('c')],
      edges: [],
      onProgress,
    });

    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { completed: 1, total: 3, percentage: 33 },
      { completed: 2, total: 3, percentage: 67 },
      { completed: 3, total: 3, percentage: 100 },
    ]);
  });

  it('reports initial progress when cached outputs exist', async () => {
    const onProgress = vi.fn();

    await executeWorkflow({
      nodes: [createChipNode('a'), createChipNode('b')],
      edges: [],
      onProgress,
      initialNodeOutputs: {
        a: { out: { type: 'text', value: 'cached' } },
        'not-in-this-run': { out: { type: 'text', value: 'ignored' } },
      },
    });

    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([
      { completed: 1, total: 2, percentage: 50 },
      { completed: 2, total: 2, percentage: 100 },
    ]);
  });

  it('returns workflow metadata', async () => {
    const result = await executeWorkflow({ nodes: [createChipNode('a')], edges: [] });

    expect(result.workflowId).toMatch(/^workflow-\d+$/);
    expect(typeof result.duration).toBe('number');
    expect(result.duration).toBeGreaterThanOrEqual(0);
    expect(result).toMatchObject({
      success: true,
      completedCount: 1,
      skippedNodes: [],
      reusedNodes: [],
    });
  });

  it('accepts a context option', async () => {
    const result = await executeWorkflow({
      nodes: [createChipNode('a')],
      edges: [],
      context: { sessionId: 'session-123' },
    });

    expect(result.success).toBe(true);
  });
});

// =============================================================================
// Through the real providers (only `invoke` is mocked)
// =============================================================================

describe('executeWorkflow: with the real provider layer', () => {
  it('runs an image node on Replicate and records the prediction id', async () => {
    routeInvoke({
      replicate_get_model: () => {
        throw new Error('schema unavailable');
      },
      replicate_create_prediction: {
        id: 'pred-1',
        status: 'succeeded',
        output: ['https://replicate.delivery/pbxt/out.png'],
      },
    });
    const node = createImageNode('image1', {
      model: 'test-owner/test-model',
      prompt: 'A product shot',
    });

    const result = await executeWorkflow({ nodes: [node], edges: [] });

    expect(result.success).toBe(true);
    expect(invokeCalls('replicate_create_prediction')).toEqual([
      { model: 'test-owner/test-model', input: { prompt: 'A product shot' } },
    ]);
    expect(result.nodeOutputs.image1).toEqual({
      out: {
        type: 'image',
        value: 'https://replicate.delivery/pbxt/out.png',
        values: ['https://replicate.delivery/pbxt/out.png'],
        metadata: {
          model: 'test-owner/test-model',
          provider: 'replicate',
          predictionId: 'pred-1',
        },
      },
    });
  });

  it('runs a text node on a direct chat provider', async () => {
    routeInvoke({ llm_chat_completion: { text: 'Hello from Claude' } });

    const result = await executeWorkflow({
      nodes: [
        createTextNode('text1', {
          model: 'anthropic/claude-sonnet-4.5',
          provider: 'anthropic',
          prompt: 'Say hello',
        }),
      ],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(invokeCalls('llm_chat_completion')).toEqual([
      {
        request: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'Say hello' }],
          system: null,
          temperature: null,
          maxTokens: null,
        },
      },
    ]);
    expect(result.nodeOutputs.text1.out).toEqual({
      type: 'text',
      value: 'Hello from Claude',
      values: ['Hello from Claude'],
      metadata: { model: 'anthropic/claude-sonnet-4.5', provider: 'anthropic' },
    });
  });

  it('surfaces string provider rejections as readable node errors', async () => {
    mockInvoke.mockRejectedValue('Replicate API key not configured. Please add it in Settings.');
    const onNodeError = vi.fn();
    const nodes = [
      createImageNode('image1', {
        model: 'black-forest-labs/flux-2-klein-4b',
        prompt: 'A studio product shot',
      }),
    ];

    const result = await executeWorkflow({ nodes, edges: [], onNodeError });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Replicate API key not configured. Please add it in Settings.');
    expect(onNodeError).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'image1' }),
      expect.objectContaining({
        message: 'Replicate API key not configured. Please add it in Settings.',
      })
    );
  });

  it('creates only one prediction when a schema-backed creation fails', async () => {
    routeInvoke({
      replicate_get_model: {
        latest_version: {
          openapi_schema: {
            components: {
              schemas: {
                Input: {
                  type: 'object',
                  required: ['prompt'],
                  properties: {
                    prompt: { type: 'string', 'x-order': 1 },
                  },
                },
                Output: {
                  type: 'array',
                  items: { type: 'string', format: 'uri' },
                },
              },
            },
          },
        },
      },
      replicate_create_prediction: () => {
        throw { message: 'Replicate quota exceeded' };
      },
    });

    const result = await executeWorkflow({
      nodes: [
        createImageNode('image1', { model: 'test-owner/test-model', prompt: 'A product shot' }),
      ],
      edges: [],
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Replicate quota exceeded');
    expect(invokeCalls('replicate_get_model')).toEqual([
      { owner: 'test-owner', modelName: 'test-model' },
    ]);
    expect(invokeCalls('replicate_create_prediction')).toEqual([
      { model: 'test-owner/test-model', input: { prompt: 'A product shot' } },
    ]);
  });

  it('cancels the Replicate prediction when the run is aborted', async () => {
    routeInvoke({
      replicate_get_model: () => {
        throw new Error('schema unavailable');
      },
      replicate_create_prediction: { id: 'pred-9', status: 'starting' },
      replicate_get_prediction: { id: 'pred-9', status: 'processing' },
      replicate_cancel_prediction: undefined,
    });
    const controller = new AbortController();
    const onNodeError = vi.fn();
    const onNodeSkip = vi.fn();
    const node = createImageNode('image1', { model: 'test-owner/test-model' });

    const run = executeWorkflow({
      nodes: [node],
      edges: [],
      signal: controller.signal,
      onNodeError,
      onNodeSkip,
    });

    await vi.waitFor(() => expect(invokeCalls('replicate_create_prediction')).toHaveLength(1));
    controller.abort();
    const result = await run;

    expect(result).toMatchObject({ success: false, stopped: true, error: STOPPED_MESSAGE });
    expect(invokeCalls('replicate_cancel_prediction')).toEqual([{ predictionId: 'pred-9' }]);
    expect(onNodeError).not.toHaveBeenCalled();
    expect(onNodeSkip).toHaveBeenCalledWith(node, 'stopped');
  });
});

// =============================================================================
// Lists, elements, variants and local media tools
// =============================================================================

// Items salvaged from a failed list run are kept between runs; start each test clean.
beforeEach(() => {
  clearSalvagedItems();
});

const at = (node, x, y) => ({ ...node, position: { x, y } });

const createListNode = (id, overrides = {}) => ({
  id,
  type: 'list',
  data: { items: 'one\ntwo\nthree', mode: 'auto', maxItems: 8, template: '', ...overrides },
});

const createElementNode = (id, overrides = {}) => ({
  id,
  type: 'element',
  data: {
    name: 'Mara',
    description: 'a woman in a yellow raincoat',
    images: [],
    ...overrides,
  },
});

const createToolNode = (id, type, overrides = {}) => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data: { ...overrides },
});

/** An image node whose prompt comes from whatever is connected. */
const createListImageNode = (id, overrides = {}) =>
  createImageNode(id, { prompt: '', ...overrides });

/** The node as the app keeps it after a run (see onNodeComplete in useWorkflowRunner). */
const storeLikeTheApp = (node, output, meta) => {
  const payload = Object.values(output)[0];
  const values = Array.isArray(payload.localValues) ? payload.localValues : payload.values;
  const primary = payload.localValue ?? payload.value;
  const outputs = Array.isArray(values) && values.length > 0 ? values : [primary];
  return {
    ...node,
    data: {
      ...node.data,
      output: primary,
      outputs: outputs.length > 1 ? outputs : undefined,
      outputKey: meta.requestKey,
      outputIsList: meta.isList ? true : undefined,
      outputItemKeys: meta.isList ? meta.itemKeys : undefined,
      selectedOutputIndex: undefined,
      lastRunAt: Date.now(),
    },
  };
};

/** Run once and return the nodes with their results stored, lists and tools included. */
const runAndStore = async (nodes, edges = [], options = {}) => {
  const completed = new Map();
  const result = await executeWorkflow({
    nodes,
    edges,
    ...options,
    onNodeComplete: (node, output, meta) => completed.set(node.id, { output, meta }),
  });
  expect(result.success).toBe(true);
  return nodes.map((node) => {
    const entry = completed.get(node.id);
    return entry?.meta?.requestKey ? storeLikeTheApp(node, entry.output, entry.meta) : node;
  });
};

const promptsSent = () => mockRunPrepared.mock.calls.map(([prepared]) => promptOf(prepared));

describe('executeWorkflow: list node', () => {
  const runList = async (data, extra = {}) => {
    const onNodeDataPatch = vi.fn();
    const node = createListNode('list1', data);
    const result = await executeWorkflow({
      nodes: [node, ...(extra.nodes || [])],
      edges: extra.edges || [],
      onNodeDataPatch,
    });
    return { result, node, onNodeDataPatch, out: result.nodeOutputs.list1?.out };
  };

  it('publishes its items as a list, one per line', async () => {
    const { result, out, onNodeDataPatch } = await runList({ items: 'a fox\na whale\na frog\n' });

    expect(result.success).toBe(true);
    expect(out).toEqual({
      type: 'text',
      value: 'a fox',
      values: ['a fox', 'a whale', 'a frog'],
      isList: true,
    });
    // Typed-in items are already visible on the node: nothing to store.
    expect(onNodeDataPatch).not.toHaveBeenCalled();
  });

  it('reads items the way its mode says', async () => {
    const json = '["a fox", "a whale"]';

    expect((await runList({ items: json, mode: 'auto' })).out.values).toEqual(['a fox', 'a whale']);
    expect((await runList({ items: json, mode: 'json' })).out.values).toEqual(['a fox', 'a whale']);
    expect((await runList({ items: json, mode: 'lines' })).out.values).toEqual([json]);
    expect(
      (await runList({ items: 'a fox\nruns\n\na whale\ndives', mode: 'paragraphs' })).out.values
    ).toEqual(['a fox runs', 'a whale dives']);
  });

  it('reads items automatically when no mode is set', async () => {
    const { out } = await runList({ items: '1. a fox\n2. a whale', mode: undefined });

    expect(out.values).toEqual(['a fox', 'a whale']);
  });

  it('keeps at most maxItems items, 8 when unset and never more than 24', async () => {
    const forty = Array.from({ length: 40 }, (_, index) => `item ${index + 1}`).join('\n');

    expect((await runList({ items: forty, maxItems: 3 })).out.values).toEqual([
      'item 1',
      'item 2',
      'item 3',
    ]);
    expect((await runList({ items: forty, maxItems: undefined })).out.values).toHaveLength(8);
    expect((await runList({ items: forty, maxItems: 100 })).out.values).toHaveLength(24);
  });

  it('wraps every item in the template, with {item} and {index}', async () => {
    const { out } = await runList({
      items: 'a fox\na whale',
      template: '  Shot {index}: {item}. Cinematic film still ({index}/2)  ',
    });

    expect(out).toEqual({
      type: 'text',
      value: 'Shot 1: a fox. Cinematic film still (1/2)',
      values: [
        'Shot 1: a fox. Cinematic film still (1/2)',
        'Shot 2: a whale. Cinematic film still (2/2)',
      ],
      isList: true,
    });
  });

  it('ignores a template that does not place {item}', async () => {
    const { out } = await runList({ items: 'a fox\na whale', template: 'Shot {index}' });

    expect(out.values).toEqual(['a fox', 'a whale']);
  });

  // Suspected bug (minor): {index} is replaced after {item} is filled in, so the item's
  // own text is rewritten too ("the 1 card").
  it('leaves an item that contains "{index}" as it was written', async () => {
    const { out } = await runList({ items: 'the {index} card', template: '{item}, shot {index}' });

    expect(out.values).toEqual(['the {index} card, shot 1']);
  });

  it('fails when it has no items and nothing is connected', async () => {
    const { result } = await runList({ items: '  \n ' });

    expect(result.success).toBe(false);
    expect(result.error).toBe('List: add items, one per line, or connect a text node.');
  });

  it('turns connected text into the list instead of its own items, and reports what it became', async () => {
    stubProvider(() => ({ values: ['```json\n["shot A", "shot B", "shot C"]\n```'] }));

    const { result, node, onNodeDataPatch, out } = await runList(
      { items: 'own item', maxItems: 2, template: '{item}. Warm colour grade' },
      { nodes: [createTextNode('text1')], edges: [edge('text1', 'list1')] }
    );

    expect(result.success).toBe(true);
    expect(out).toEqual({
      type: 'text',
      value: 'shot A. Warm colour grade',
      values: ['shot A. Warm colour grade', 'shot B. Warm colour grade'],
      isList: true,
    });
    // The node shows the items as read, before the template is applied.
    expect(onNodeDataPatch).toHaveBeenCalledTimes(1);
    expect(onNodeDataPatch).toHaveBeenCalledWith(node, { resolvedItems: ['shot A', 'shot B'] });
  });

  it('fails when the connected text has no items, even if it has items of its own', async () => {
    stubProvider(() => ({ values: ['   '] }));

    const { result, onNodeDataPatch } = await runList(
      { items: 'own item' },
      { nodes: [createTextNode('text1')], edges: [edge('text1', 'list1')] }
    );

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      'List: the connected text has no items. Use one item per line, or a JSON array.'
    );
    expect(onNodeDataPatch).not.toHaveBeenCalled();
  });

  it('passes a connected list on, limited and wrapped in its own template', async () => {
    const { result } = await executeWorkflow({
      nodes: [
        createListNode('first', { items: 'a\nb\nc\nd' }),
        createListNode('second', { items: 'ignored', maxItems: 3, template: '[{item}]' }),
      ],
      edges: [edge('first', 'second')],
    }).then((value) => ({ result: value }));

    expect(result.nodeOutputs.second.out).toEqual({
      type: 'text',
      value: '[a]',
      values: ['[a]', '[b]', '[c]'],
      isList: true,
    });
  });

  it('does not take a connected chip for its text', async () => {
    const { result } = await executeWorkflow({
      nodes: [createChipNode('chip1', { content: 'chip text' }), createListNode('list1')],
      edges: [edge('chip1', 'list1')],
    }).then((value) => ({ result: value }));

    expect(result.nodeOutputs.list1.out.values).toEqual(['one', 'two', 'three']);
  });

  it('shows a display node the list as one numbered text', async () => {
    await executeWorkflow({
      nodes: [createListNode('list1', { items: 'a fox\na whale' }), createDisplayTextNode('show')],
      edges: [edge('list1', 'show')],
    });

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('nodeContentChanged', {
      sourceId: 'list1',
      targetId: 'show',
      sourceHandle: 'out',
      targetHandle: 'in',
      content: {
        type: 'text',
        value: '1. a fox\n\n2. a whale',
        values: ['a fox', 'a whale'],
        isList: true,
      },
    });
  });
});

describe('executeWorkflow: generation nodes with a list input', () => {
  const listEdges = [edge('list1', 'image1')];
  const listNodes = (items = 'one\ntwo\nthree', imageData = {}) => [
    createListNode('list1', { items }),
    createListImageNode('image1', imageData),
  ];

  it('runs once per item and publishes the results as a list', async () => {
    stubProvider(echoProvider);
    const onNodeStart = vi.fn();
    const onNodeComplete = vi.fn();
    const nodes = listNodes();

    const result = await executeWorkflow({ nodes, edges: listEdges, onNodeStart, onNodeComplete });

    expect(result.success).toBe(true);
    expect(promptsSent()).toEqual(['one', 'two', 'three']);
    expect(result.nodeOutputs.image1).toEqual({
      out: {
        type: 'image',
        value: 'echo:one',
        values: ['echo:one', 'echo:two', 'echo:three'],
        isList: true,
        metadata: { model: 'fal-ai/flux/dev', provider: 'fal' },
      },
    });
    // The node starts once, not once per item, and counts as one node.
    expect(onNodeStart.mock.calls.map(([node]) => node.id)).toEqual(['list1', 'image1']);
    expect(onNodeComplete).toHaveBeenCalledTimes(2);
    expect(result.completedCount).toBe(2);
  });

  it('reports the request hash of every item, in item order, and one hash for the whole list', async () => {
    stubProvider(echoProvider);
    const onNodeComplete = vi.fn();
    const nodes = listNodes();

    await executeWorkflow({ nodes, edges: listEdges, onNodeComplete });

    const itemKeys = await Promise.all(
      ['one', 'two', 'three'].map(async (item) =>
        hashRequest(await prepareNodeRequest(nodes[1], { in: { type: 'text', value: item } }))
      )
    );
    const [, , meta] = onNodeComplete.mock.calls.find(([node]) => node.id === 'image1');
    expect(new Set(itemKeys).size).toBe(3);
    expect(meta).toEqual({ requestKey: hashRequest({ list: itemKeys }), itemKeys, isList: true });
  });

  it('reports only a requestKey for a node without a list input', async () => {
    stubProvider(echoProvider);
    const onNodeComplete = vi.fn();

    await executeWorkflow({ nodes: [createImageNode('image1')], edges: [], onNodeComplete });

    expect(Object.keys(onNodeComplete.mock.calls[0][2])).toEqual(['requestKey']);
  });

  it('keeps the results in item order, whatever order they arrive in', async () => {
    const delays = { one: 30, two: 15, three: 1 };
    stubProvider(async (prepared) => {
      const prompt = promptOf(prepared);
      await new Promise((resolve) => setTimeout(resolve, delays[prompt]));
      return { values: [`echo:${prompt}`] };
    });

    const result = await executeWorkflow({ nodes: listNodes(), edges: listEdges });

    expect(result.nodeOutputs.image1.out.values).toEqual(['echo:one', 'echo:two', 'echo:three']);
  });

  it('sends at most three items to the provider at the same time', async () => {
    let inFlight = 0;
    let peak = 0;
    stubProvider(async (prepared) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { values: [`echo:${promptOf(prepared)}`] };
    });
    const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

    const result = await executeWorkflow({ nodes: listNodes(items.join('\n')), edges: listEdges });

    expect(peak).toBe(3);
    expect(mockRunPrepared).toHaveBeenCalledTimes(8);
    expect(result.nodeOutputs.image1.out.values).toEqual(items.map((item) => `echo:${item}`));
  });

  it('reports how many items are done as they finish', async () => {
    stubProvider(echoProvider);
    const onNodeProgress = vi.fn();
    const nodes = listNodes();

    await executeWorkflow({ nodes, edges: listEdges, onNodeProgress });

    expect(onNodeProgress.mock.calls).toEqual([
      [nodes[1], { completed: 0, total: 3 }],
      [nodes[1], { completed: 1, total: 3 }],
      [nodes[1], { completed: 2, total: 3 }],
      [nodes[1], { completed: 3, total: 3 }],
    ]);
  });

  it('does not report item progress for a node without a list input', async () => {
    stubProvider(echoProvider);
    const onNodeProgress = vi.fn();

    await executeWorkflow({ nodes: [createImageNode('image1')], edges: [], onNodeProgress });

    expect(onNodeProgress).not.toHaveBeenCalled();
  });

  it('hands the abort signal to every item, and no partial-text callback', async () => {
    stubProvider(echoProvider);
    const controller = new AbortController();

    await executeWorkflow({
      nodes: listNodes('one\ntwo'),
      edges: listEdges,
      signal: controller.signal,
      onNodePartial: vi.fn(),
    });

    const hooks = mockRunPrepared.mock.calls.map(([, given]) => given);
    expect(hooks.map((given) => given.signal)).toEqual([controller.signal, controller.signal]);
    expect(hooks.some((given) => given.onPartialText)).toBe(false);
  });

  it('runs a text node once per item too', async () => {
    stubProvider(echoProvider);

    const result = await executeWorkflow({
      nodes: [
        createListNode('list1', { items: 'one\ntwo' }),
        createTextNode('text1', { prompt: '' }),
      ],
      edges: [edge('list1', 'text1')],
    });

    expect(result.nodeOutputs.text1.out).toEqual({
      type: 'text',
      value: 'echo:one',
      values: ['echo:one', 'echo:two'],
      isList: true,
      metadata: { model: 'openai/gpt-4o-mini', provider: 'openrouter' },
    });
  });

  it('uses a plain input for every item of the list', async () => {
    stubProvider(echoProvider);
    const nodes = [
      createListNode('list1', { items: 'one\ntwo' }),
      createMediaNode('media1', { mediaPath: 'https://example.com/hero.png' }),
      createListImageNode('image1'),
    ];

    await executeWorkflow({ nodes, edges: [edge('list1', 'image1'), edge('media1', 'image1')] });

    expect(mockRunPrepared.mock.calls.map(([prepared]) => prepared.input)).toEqual([
      { prompt: 'one', image_url: 'https://example.com/hero.png' },
      { prompt: 'two', image_url: 'https://example.com/hero.png' },
    ]);
  });

  it('carries a list through a chain: each frame is animated with its own shot text', async () => {
    stubProvider((prepared) => ({
      values: [`https://fal.media/${prepared.outputType}-${promptOf(prepared)}`],
    }));
    const nodes = [
      createListNode('list1', { items: 'dawn\nnoon\ndusk' }),
      createListImageNode('frames'),
      createVideoNode('shots', { prompt: '' }),
    ];
    const edges = [
      edge('list1', 'frames'),
      edge('list1', 'shots'),
      edge('frames', 'shots', 'out', 'start-frame'),
    ];

    const result = await executeWorkflow({ nodes, edges });

    expect(result.success).toBe(true);
    const videoRequests = mockRunPrepared.mock.calls
      .map(([prepared]) => prepared)
      .filter((prepared) => prepared.outputType === 'video');
    expect(videoRequests.map((prepared) => prepared.input)).toEqual([
      { prompt: 'dawn', image_url: 'https://fal.media/image-dawn' },
      { prompt: 'noon', image_url: 'https://fal.media/image-noon' },
      { prompt: 'dusk', image_url: 'https://fal.media/image-dusk' },
    ]);
    expect(result.nodeOutputs.shots['video-out']).toEqual({
      type: 'video',
      value: 'https://fal.media/video-dawn',
      values: [
        'https://fal.media/video-dawn',
        'https://fal.media/video-noon',
        'https://fal.media/video-dusk',
      ],
      isList: true,
      metadata: { model: 'fal-ai/ltx-video', provider: 'fal' },
    });
  });

  it('repeats the last item of the shorter of two lists', async () => {
    stubProvider(echoProvider);
    const nodes = [
      createListNode('prompts', { items: 'one\ntwo\nthree' }),
      createListNode('urls', {
        items: 'https://example.com/a.png\nhttps://example.com/b.png',
        mode: 'lines',
      }),
      createListImageNode('frames'),
      createVideoNode('shots', { prompt: '' }),
    ];
    const edges = [
      edge('urls', 'frames'),
      edge('prompts', 'shots'),
      edge('frames', 'shots', 'out', 'start-frame'),
    ];

    await executeWorkflow({ nodes, edges });

    const videoInputs = mockRunPrepared.mock.calls
      .map(([prepared]) => prepared)
      .filter((prepared) => prepared.outputType === 'video')
      .map((prepared) => prepared.input);
    expect(videoInputs).toEqual([
      { prompt: 'one', image_url: 'echo:https://example.com/a.png' },
      { prompt: 'two', image_url: 'echo:https://example.com/b.png' },
      { prompt: 'three', image_url: 'echo:https://example.com/b.png' },
    ]);
  });

  describe('when an item fails', () => {
    const failOn =
      (failing, message = 'boom') =>
      (prepared) => {
        const prompt = promptOf(prepared);
        if (failing.includes(prompt)) throw new Error(message);
        return { values: [`echo:${prompt}`] };
      };

    it('fails the node with the number of the item', async () => {
      stubProvider(failOn(['two'], 'content was flagged'));
      const onNodeError = vi.fn();
      const onNodeComplete = vi.fn();
      const nodes = listNodes();

      const result = await executeWorkflow({
        nodes,
        edges: listEdges,
        onNodeError,
        onNodeComplete,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Item 2 of 3: content was flagged');
      expect(onNodeError).toHaveBeenCalledTimes(1);
      expect(onNodeError.mock.calls[0][0]).toBe(nodes[1]);
      expect(onNodeError.mock.calls[0][1].message).toBe('Item 2 of 3: content was flagged');
      expect(onNodeComplete.mock.calls.map(([node]) => node.id)).toEqual(['list1']);
      expect(result.nodeOutputs.image1).toBeUndefined();
    });

    it('fails with a readable message when the model returns nothing for an item', async () => {
      stubProvider((prepared) => ({ values: promptOf(prepared) === 'one' ? [] : ['ok'] }));

      const result = await executeWorkflow({ nodes: listNodes('one\ntwo'), edges: listEdges });

      expect(result.error).toBe('Item 1 of 2: The model returned no output.');
    });

    it('does not start the items that were still waiting', async () => {
      stubProvider(async (prepared) => {
        const prompt = promptOf(prepared);
        // The failure arrives while the first and third item are still running.
        if (prompt === 'b') throw new Error('boom');
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { values: [`echo:${prompt}`] };
      });

      const result = await executeWorkflow({
        nodes: listNodes('a\nb\nc\nd\ne\nf'),
        edges: listEdges,
      });

      expect(result.error).toBe('Item 2 of 6: boom');
      expect(promptsSent().sort()).toEqual(['a', 'b', 'c']);
    });

    it('keeps the items that finished, so the next run only generates what is missing', async () => {
      stubProvider(failOn(['two']));
      const nodes = listNodes();
      const failed = await executeWorkflow({ nodes, edges: listEdges });
      expect(failed.success).toBe(false);
      mockRunPrepared.mockClear();
      stubProvider((prepared) => ({ values: [`retry:${promptOf(prepared)}`] }));
      const onNodeProgress = vi.fn();

      const result = await executeWorkflow({ nodes, edges: listEdges, onNodeProgress });

      expect(result.success).toBe(true);
      expect(promptsSent()).toEqual(['two']);
      expect(result.nodeOutputs.image1.out.values).toEqual(['echo:one', 'retry:two', 'echo:three']);
      expect(result.reusedNodes).toEqual([]);
      expect(onNodeProgress.mock.calls.map(([, progress]) => progress)).toEqual([
        { completed: 2, total: 3 },
        { completed: 3, total: 3 },
      ]);
    });

    it('uses the kept items even when the node is forced to run again', async () => {
      stubProvider(failOn(['two']));
      const nodes = listNodes();
      await executeWorkflow({ nodes, edges: listEdges });
      mockRunPrepared.mockClear();
      stubProvider(echoProvider);

      const result = await executeWorkflow({ nodes, edges: listEdges, forceNodeIds: ['image1'] });

      expect(result.success).toBe(true);
      expect(promptsSent()).toEqual(['two']);
    });

    it('forgets the kept items once a run has succeeded', async () => {
      stubProvider(failOn(['two']));
      const nodes = listNodes();
      await executeWorkflow({ nodes, edges: listEdges });
      stubProvider(echoProvider);
      await executeWorkflow({ nodes, edges: listEdges });
      mockRunPrepared.mockClear();

      // The node stored nothing (as a test node), so a third run generates all three again.
      await executeWorkflow({ nodes, edges: listEdges });

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
    });

    it('forgets the kept items when clearSalvagedItems is called', async () => {
      stubProvider(failOn(['two']));
      const nodes = listNodes();
      await executeWorkflow({ nodes, edges: listEdges });
      mockRunPrepared.mockClear();
      stubProvider(echoProvider);

      clearSalvagedItems();
      await executeWorkflow({ nodes, edges: listEdges });

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
    });

    it('forgets the kept items after 45 minutes', async () => {
      stubProvider(failOn(['two']));
      const nodes = listNodes();
      await executeWorkflow({ nodes, edges: listEdges });
      mockRunPrepared.mockClear();
      stubProvider(echoProvider);
      const later = Date.now() + 46 * 60 * 1000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(later);

      try {
        await executeWorkflow({ nodes, edges: listEdges });
      } finally {
        nowSpy.mockRestore();
      }

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
    });

    it('still uses the kept items shortly before 45 minutes have passed', async () => {
      stubProvider(failOn(['two']));
      const nodes = listNodes();
      await executeWorkflow({ nodes, edges: listEdges });
      mockRunPrepared.mockClear();
      stubProvider(echoProvider);
      const later = Date.now() + 40 * 60 * 1000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(later);

      try {
        await executeWorkflow({ nodes, edges: listEdges });
      } finally {
        nowSpy.mockRestore();
      }

      expect(promptsSent()).toEqual(['two']);
    });

    it('only uses a kept item for the same request', async () => {
      stubProvider(failOn(['two']));
      await executeWorkflow({ nodes: listNodes(), edges: listEdges });
      mockRunPrepared.mockClear();
      stubProvider(echoProvider);

      // The model changed, so none of the kept results answers the new requests.
      await executeWorkflow({
        nodes: listNodes('one\ntwo\nthree', { model: 'fal-ai/flux/schnell' }),
        edges: listEdges,
      });

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
    });

    it('keeps the items of each node apart', async () => {
      stubProvider(failOn(['two']));
      await executeWorkflow({ nodes: listNodes(), edges: listEdges });
      mockRunPrepared.mockClear();
      stubProvider(echoProvider);

      await executeWorkflow({
        nodes: [createListNode('list1'), createListImageNode('other')],
        edges: [edge('list1', 'other')],
      });

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
    });
  });

  describe('stopping', () => {
    it('stops the node without an error and keeps the items that finished for the next run', async () => {
      const controller = new AbortController();
      stubProvider((prepared, hooks) =>
        promptOf(prepared) === 'one' ? { values: ['echo:one'] } : hangUntilAborted(prepared, hooks)
      );
      const onNodeError = vi.fn();
      const onNodeSkip = vi.fn();
      const nodes = listNodes();

      const result = await executeWorkflow({
        nodes,
        edges: listEdges,
        signal: controller.signal,
        onNodeError,
        onNodeSkip,
        onNodeProgress: (_node, progress) => {
          if (progress.completed === 1) controller.abort();
        },
      });

      expect(result.success).toBe(false);
      expect(result.stopped).toBe(true);
      expect(result.error).toBe(STOPPED_MESSAGE);
      expect(onNodeError).not.toHaveBeenCalled();
      expect(onNodeSkip).toHaveBeenCalledWith(nodes[1], 'stopped');
      expect(result.nodeOutputs.image1).toBeUndefined();

      mockRunPrepared.mockClear();
      stubProvider(echoProvider);
      const resumed = await executeWorkflow({ nodes, edges: listEdges });

      expect(resumed.success).toBe(true);
      expect(promptsSent()).toEqual(['two', 'three']);
    });
  });

  describe('reusing stored items', () => {
    it('reuses every item of an unchanged list without calling the provider', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStore(listNodes(), listEdges);
      expect(stored[1].data.outputIsList).toBe(true);
      expect(stored[1].data.outputItemKeys).toHaveLength(3);
      mockRunPrepared.mockClear();
      const onNodeStart = vi.fn();
      const onNodeSkip = vi.fn();
      const onNodeComplete = vi.fn();
      const onNodeProgress = vi.fn();

      const result = await executeWorkflow({
        nodes: stored,
        edges: listEdges,
        onNodeStart,
        onNodeSkip,
        onNodeComplete,
        onNodeProgress,
      });

      expect(mockRunPrepared).not.toHaveBeenCalled();
      expect(result.reusedNodes).toEqual(['image1']);
      expect(onNodeSkip).toHaveBeenCalledWith(stored[1], 'reused');
      expect(onNodeStart.mock.calls.map(([node]) => node.id)).toEqual(['list1']);
      expect(onNodeComplete.mock.calls.map(([node]) => node.id)).toEqual(['list1']);
      expect(onNodeProgress).not.toHaveBeenCalled();
      expect(result.nodeOutputs.image1.out).toEqual({
        type: 'image',
        value: 'echo:one',
        values: ['echo:one', 'echo:two', 'echo:three'],
        isList: true,
        metadata: { model: 'fal-ai/flux/dev', provider: 'fal', reused: true },
      });
    });

    it('regenerates three selected shots out of twelve, including repeated prompts', async () => {
      const shots = Array.from({ length: 12 }, (_, i) => (i < 2 ? 'twins' : 'scene ' + i));
      const nodes = [
        createListNode('list1', { items: shots.join('\n'), maxItems: 12 }),
        createListImageNode('image1'),
      ];
      let n = 0;
      stubProvider(() => ({ values: [String(++n)] }));
      const stored = await runAndStore(nodes, listEdges);
      mockRunPrepared.mockClear();
      const result = await executeWorkflow({
        nodes: stored,
        edges: listEdges,
        forceNodeIds: ['image1'],
        selection: { nodeId: 'image1', indices: [1, 5, 11] },
      });
      expect(promptsSent()).toEqual(['twins', 'scene 5', 'scene 11']);
      expect(result.nodeOutputs.image1.out.values).toEqual([
        '1',
        '13',
        '3',
        '4',
        '5',
        '14',
        '7',
        '8',
        '9',
        '10',
        '11',
        '15',
      ]);
    });

    it('never expands a stale selection into a full run', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStore(listNodes(), listEdges);
      stored[0].data.items = 'different\ntwo\nthree';
      mockRunPrepared.mockClear();
      const result = await executeWorkflow({
        nodes: stored,
        edges: listEdges,
        selection: { nodeId: 'image1', indices: [1] },
      });
      expect(result.success).toBe(false);
      expect(mockRunPrepared).not.toHaveBeenCalled();
    });

    it('checks each expired result on disk and pays only for missing files', async () => {
      stubProvider((request) => ({ values: ['https://replicate.delivery/' + promptOf(request)] }));
      const stored = await runAndStore(listNodes(), listEdges);
      stored[1].data.lastRunAt = 0;
      mockRunPrepared.mockClear();
      routeInvoke({ media_files_exist: () => [true, false, true] });
      const result = await executeWorkflow({
        nodes: stored,
        edges: listEdges,
        findCopies: async (urls) =>
          Object.fromEntries(urls.map((url) => [url, '/dl/' + url.split('/').pop()])),
      });
      expect(result.success).toBe(true);
      expect(promptsSent()).toEqual(['two']);
    });

    it('keeps a downstream cache hit and sends local bytes only for the changed shot', async () => {
      const image = createImageNode('image1');
      const video = createVideoNode('video1');
      const edges = [edge('image1', 'video1')];
      const url = 'https://replicate.delivery/frame.png';
      stubProvider((request) => ({
        values: [request.outputType === 'image' ? url : 'https://fal.media/video.mp4'],
      }));
      const stored = await runAndStore([image, video], edges);
      stored[0].data.lastRunAt = 0;
      const findCopies = async () => ({ [url]: '/out/frame.png' });
      const bytes = 'data:image/png;base64,AAAA';
      routeInvoke({ media_files_exist: [true], read_file_as_base64: bytes });
      mockRunPrepared.mockClear();
      await executeWorkflow({ nodes: stored, edges, findCopies });
      expect(mockRunPrepared).not.toHaveBeenCalled();
      expect(invokeCalls('read_file_as_base64')).toEqual([]);
      stored[1].data.prompt = 'new shot';
      const edited = await executeWorkflow({ nodes: stored, edges, findCopies });
      expect(edited.success).toBe(true);
      expect(promptsSent()).toEqual(['new shot']);
      expect(Object.values(mockRunPrepared.mock.calls[0][0].input)).toContain(bytes);

      mockRunPrepared.mockClear();
      await executeWorkflow({
        nodes: stored,
        edges,
        findCopies,
        initialNodeOutputs: { image1: edited.nodeOutputs.image1 },
      });
      expect(promptsSent()).toEqual(['new shot']);
      expect(Object.values(mockRunPrepared.mock.calls[0][0].input)).toContain(bytes);
    });

    it('generates only the item that changed', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStore(listNodes(), listEdges);
      mockRunPrepared.mockClear();
      const edited = [createListNode('list1', { items: 'one\nTWO\nthree' }), stored[1]];
      const onNodeStart = vi.fn();
      const onNodeProgress = vi.fn();
      const onNodeComplete = vi.fn();

      const result = await executeWorkflow({
        nodes: edited,
        edges: listEdges,
        onNodeStart,
        onNodeProgress,
        onNodeComplete,
      });

      expect(promptsSent()).toEqual(['TWO']);
      expect(result.reusedNodes).toEqual([]);
      expect(result.nodeOutputs.image1.out.values).toEqual(['echo:one', 'echo:TWO', 'echo:three']);
      expect(result.nodeOutputs.image1.out.metadata).toEqual({
        model: 'fal-ai/flux/dev',
        provider: 'fal',
      });
      expect(onNodeStart.mock.calls.filter(([node]) => node.id === 'image1')).toHaveLength(1);
      expect(onNodeProgress.mock.calls.map(([, progress]) => progress)).toEqual([
        { completed: 2, total: 3 },
        { completed: 3, total: 3 },
      ]);
      // The new hashes replace the stored ones.
      const [, , meta] = onNodeComplete.mock.calls.find(([node]) => node.id === 'image1');
      expect(meta.itemKeys[0]).toBe(stored[1].data.outputItemKeys[0]);
      expect(meta.itemKeys[1]).not.toBe(stored[1].data.outputItemKeys[1]);
      expect(meta.itemKeys[2]).toBe(stored[1].data.outputItemKeys[2]);
      expect(meta.requestKey).not.toBe(stored[1].data.outputKey);
    });

    it('generates only the item that was added', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStore(listNodes(), listEdges);
      mockRunPrepared.mockClear();
      const edited = [createListNode('list1', { items: 'one\ntwo\nthree\nfour' }), stored[1]];

      const result = await executeWorkflow({ nodes: edited, edges: listEdges });

      expect(promptsSent()).toEqual(['four']);
      expect(result.nodeOutputs.image1.out.values).toEqual([
        'echo:one',
        'echo:two',
        'echo:three',
        'echo:four',
      ]);
    });

    it('reuses stored items in the new order when the list is reordered or shortened', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStore(listNodes(), listEdges);
      mockRunPrepared.mockClear();
      const edited = [createListNode('list1', { items: 'three\none' }), stored[1]];

      const result = await executeWorkflow({ nodes: edited, edges: listEdges });

      expect(mockRunPrepared).not.toHaveBeenCalled();
      expect(result.reusedNodes).toEqual(['image1']);
      expect(result.nodeOutputs.image1.out.value).toBe('echo:three');
      expect(result.nodeOutputs.image1.out.values).toEqual(['echo:three', 'echo:one']);
    });

    it('reuses a list of a single item', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStore(listNodes('only'), listEdges);
      expect(stored[1].data.outputs).toBeUndefined();
      mockRunPrepared.mockClear();

      const result = await executeWorkflow({ nodes: stored, edges: listEdges });

      expect(mockRunPrepared).not.toHaveBeenCalled();
      expect(result.nodeOutputs.image1.out).toMatchObject({
        value: 'echo:only',
        values: ['echo:only'],
        isList: true,
      });
    });

    it('generates everything again when the node is forced', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStore(listNodes(), listEdges);
      mockRunPrepared.mockClear();

      const result = await executeWorkflow({
        nodes: stored,
        edges: listEdges,
        forceNodeIds: ['image1'],
      });

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
      expect(result.reusedNodes).toEqual([]);
    });

    it('generates everything again when reuseOutputs is false', async () => {
      stubProvider(echoProvider);
      const stored = await runAndStore(listNodes(), listEdges);
      mockRunPrepared.mockClear();

      await executeWorkflow({ nodes: stored, edges: listEdges, reuseOutputs: false });

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
    });

    it('does not reuse items when the stored hashes do not line up with the stored results', async () => {
      stubProvider(echoProvider);
      const [list, image] = await runAndStore(listNodes(), listEdges);
      mockRunPrepared.mockClear();
      const damaged = {
        ...image,
        data: { ...image.data, outputItemKeys: image.data.outputItemKeys.slice(0, 2) },
      };

      await executeWorkflow({ nodes: [list, damaged], edges: listEdges });

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
    });

    it('does not treat the stored variants of a single run as list items', async () => {
      stubProvider(echoProvider);
      const [list, image] = await runAndStore(listNodes(), listEdges);
      mockRunPrepared.mockClear();
      const notAList = { ...image, data: { ...image.data, outputIsList: undefined } };

      await executeWorkflow({ nodes: [list, notAList], edges: listEdges });

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
    });

    it('does not reuse a stored list for a single run once the list is disconnected', async () => {
      stubProvider(echoProvider);
      const [, image] = await runAndStore(listNodes(), listEdges);
      mockRunPrepared.mockClear();
      const single = { ...image, data: { ...image.data, prompt: 'one' } };

      const result = await executeWorkflow({ nodes: [single], edges: [] });

      expect(promptsSent()).toEqual(['one']);
      expect(result.nodeOutputs.image1.out).not.toHaveProperty('isList');
    });

    it('does not reuse Replicate file URLs that have probably expired', async () => {
      stubProvider((prepared) => ({
        values: [`https://replicate.delivery/xyz/${promptOf(prepared)}.png`],
      }));
      const [list, image] = await runAndStore(listNodes(), listEdges);
      mockRunPrepared.mockClear();
      const old = { ...image, data: { ...image.data, lastRunAt: Date.now() - 2 * 60 * 60 * 1000 } };

      await executeWorkflow({ nodes: [list, old], edges: listEdges });

      expect(promptsSent()).toEqual(['one', 'two', 'three']);
    });

    it('feeds reused list items to the nodes after it, one run per item', async () => {
      stubProvider(echoProvider);
      const nodes = [...listNodes('one\ntwo'), createVideoNode('video1', { prompt: 'move' })];
      const edges = [...listEdges, edge('image1', 'video1', 'out', 'start-frame')];
      const stored = await runAndStore(nodes, edges);
      mockRunPrepared.mockClear();

      const result = await executeWorkflow({ nodes: stored, edges, forceNodeIds: ['video1'] });

      expect(result.reusedNodes).toEqual(['image1']);
      expect(mockRunPrepared.mock.calls.map(([prepared]) => prepared.input)).toEqual([
        { prompt: 'move', image_url: 'echo:one' },
        { prompt: 'move', image_url: 'echo:two' },
      ]);
    });
  });
});

describe('executeWorkflow: the selected result of a node with several', () => {
  const edges = [edge('image1', 'text1')];
  const storedWithVariants = async (selectedOutputIndex) => {
    stubProvider((prepared) =>
      prepared.outputType === 'image'
        ? {
            values: [
              'https://fal.media/a.png',
              'https://fal.media/b.png',
              'https://fal.media/c.png',
            ],
          }
        : echoProvider(prepared)
    );
    const [image, text] = await runAndStore(
      [createImageNode('image1'), createTextNode('text1', { prompt: 'describe' })],
      edges
    );
    mockRunPrepared.mockClear();
    return [{ ...image, data: { ...image.data, selectedOutputIndex } }, text];
  };
  const imageSentToText = () =>
    mockRunPrepared.mock.calls
      .map(([prepared]) => prepared)
      .find((prepared) => prepared.mode === 'chat').chat.messages[0].content[1].image_url.url;

  it('a fresh run publishes the first result', async () => {
    stubProvider(() => ({ values: ['https://fal.media/a.png', 'https://fal.media/b.png'] }));

    const result = await executeWorkflow({
      nodes: [createImageNode('image1', { selectedOutputIndex: 1 })],
      edges: [],
    });

    expect(result.nodeOutputs.image1.out.value).toBe('https://fal.media/a.png');
    expect(result.nodeOutputs.image1.out).not.toHaveProperty('isList');
  });

  it('a reused node publishes the result the user picked, and all of them as variants', async () => {
    const nodes = await storedWithVariants(2);

    const result = await executeWorkflow({ nodes, edges, forceNodeIds: ['text1'] });

    expect(result.reusedNodes).toEqual(['image1']);
    expect(result.nodeOutputs.image1.out).toEqual({
      type: 'image',
      value: 'https://fal.media/c.png',
      values: ['https://fal.media/a.png', 'https://fal.media/b.png', 'https://fal.media/c.png'],
      metadata: { model: 'fal-ai/flux/dev', provider: 'fal', reused: true },
    });
    // The node after it runs once, with the picked result.
    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
    expect(imageSentToText()).toBe('https://fal.media/c.png');
  });

  it('a reused node publishes the first result when nothing was picked', async () => {
    const nodes = await storedWithVariants(undefined);

    const result = await executeWorkflow({ nodes, edges });

    expect(result.nodeOutputs.image1.out.value).toBe('https://fal.media/a.png');
  });

  it('a reused node falls back to the first result when the pick is out of range', async () => {
    const nodes = await storedWithVariants(7);

    const result = await executeWorkflow({ nodes, edges });

    expect(result.nodeOutputs.image1.out.value).toBe('https://fal.media/a.png');
  });

  it('picking another result makes the node after it run again', async () => {
    const nodes = await storedWithVariants(undefined);
    const unchanged = await executeWorkflow({ nodes, edges });
    expect(unchanged.reusedNodes).toEqual(['image1', 'text1']);

    const picked = [{ ...nodes[0], data: { ...nodes[0].data, selectedOutputIndex: 1 } }, nodes[1]];
    const result = await executeWorkflow({ nodes: picked, edges });

    expect(result.reusedNodes).toEqual(['image1']);
    expect(imageSentToText()).toBe('https://fal.media/b.png');
  });

  it('a forced node publishes the first of its new results, whatever was picked before', async () => {
    const nodes = await storedWithVariants(2);
    stubProvider(() => ({
      values: ['https://fal.media/new-a.png', 'https://fal.media/new-b.png'],
    }));

    const result = await executeWorkflow({
      nodes: [nodes[0]],
      edges: [],
      forceNodeIds: ['image1'],
    });

    expect(result.nodeOutputs.image1.out.value).toBe('https://fal.media/new-a.png');
  });

  it('variants do not make the node after it run once per variant', async () => {
    const nodes = await storedWithVariants(1);

    await executeWorkflow({ nodes, edges, forceNodeIds: ['text1'] });

    expect(mockRunPrepared).toHaveBeenCalledTimes(1);
  });
});

describe('executeWorkflow: element node', () => {
  it('publishes its name and description as an element', async () => {
    const result = await executeWorkflow({ nodes: [createElementNode('el1')], edges: [] });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.el1).toEqual({
      out: {
        type: 'element',
        value: 'a woman in a yellow raincoat',
        name: 'Mara',
        description: 'a woman in a yellow raincoat',
        images: [],
      },
    });
  });

  it('trims the name and description and uses the name as value when there is no description', async () => {
    const result = await executeWorkflow({
      nodes: [createElementNode('el1', { name: '  Mara ', description: '   ' })],
      edges: [],
    });

    expect(result.nodeOutputs.el1.out).toEqual({
      type: 'element',
      value: 'Mara',
      name: 'Mara',
      description: '',
      images: [],
    });
  });

  it('fails when it has no name, description or image', async () => {
    const result = await executeWorkflow({
      nodes: [createElementNode('el1', { name: '', description: ' ', images: [] })],
      edges: [],
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Element: add a name, a description or a reference image.');
  });

  it('is enough with only a reference image', async () => {
    const result = await executeWorkflow({
      nodes: [createElementNode('el1', { name: '', description: '', images: ['/refs/a.png'] })],
      edges: [],
    });

    expect(result.success).toBe(true);
    expect(result.nodeOutputs.el1.out).toEqual({
      type: 'element',
      value: '',
      name: '',
      description: '',
      images: [{ value: '/refs/a.png' }],
    });
    // Nothing consumes the element: its file is neither uploaded nor read.
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it('ignores image entries that are blank or not text', async () => {
    const result = await executeWorkflow({
      nodes: [
        createElementNode('el1', { images: ['', '  ', null, 7, 'https://example.com/a.png'] }),
      ],
      edges: [],
    });

    expect(result.nodeOutputs.el1.out.images).toEqual([
      { value: 'https://example.com/a.png', portableValue: 'https://example.com/a.png' },
    ]);
  });

  it('uploads its images for a Replicate consumer and reports the uploads to store', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({ replicate_upload_file: UPLOAD_RESPONSE });
    stubProvider(echoProvider);
    const onNodeDataPatch = vi.fn();
    const element = createElementNode('el1', { images: ['/refs/a.png'] });
    const nodes = [
      element,
      createImageNode('image1', { model: 'owner/image-model', prompt: '@Mara waits' }),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('el1', 'image1', 'out', 'reference')],
      onNodeDataPatch,
    });

    expect(result.success).toBe(true);
    expect(invokeCalls('replicate_upload_file')).toEqual([
      { filePath: '/refs/a.png', filename: 'a.png', contentType: 'image/png' },
    ]);
    expect(invokeCalls('read_file_as_base64')).toEqual([]);
    expect(onNodeDataPatch).toHaveBeenCalledWith(element, {
      uploads: {
        '/refs/a.png': {
          url: 'https://api.replicate.com/v1/files/file-123',
          id: 'file-123',
          expiresAt: '2099-01-01T00:00:00Z',
        },
      },
    });
    expect(result.nodeOutputs.el1.out.images).toEqual([
      { value: 'https://api.replicate.com/v1/files/file-123' },
    ]);
    expect(mockRunPrepared.mock.calls[0][0]).toMatchObject({
      provider: 'replicate',
      input: {
        prompt: 'Mara (a woman in a yellow raincoat) waits',
        image: 'https://api.replicate.com/v1/files/file-123',
      },
    });
  });

  it('reuses a stored upload instead of uploading again', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({});
    stubProvider(echoProvider);
    const onNodeDataPatch = vi.fn();
    const element = createElementNode('el1', {
      images: ['/refs/a.png'],
      uploads: {
        '/refs/a.png': {
          url: 'https://api.replicate.com/v1/files/earlier',
          id: 'earlier',
          expiresAt: '2099-01-01T00:00:00Z',
        },
      },
    });

    const result = await executeWorkflow({
      nodes: [element, createImageNode('image1', { model: 'owner/image-model' })],
      edges: [edge('el1', 'image1', 'out', 'reference')],
      onNodeDataPatch,
    });

    expect(result.success).toBe(true);
    expect(invokeCalls('replicate_upload_file')).toEqual([]);
    expect(onNodeDataPatch).not.toHaveBeenCalled();
    expect(result.nodeOutputs.el1.out.images).toEqual([
      { value: 'https://api.replicate.com/v1/files/earlier' },
    ]);
  });

  it('reads its images as data URLs for a consumer on another provider', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({ read_file_as_base64: ({ filePath }) => `data:image/png;base64,${filePath}` });
    stubProvider(echoProvider);
    const onNodeDataPatch = vi.fn();

    const result = await executeWorkflow({
      nodes: [
        createElementNode('el1', { images: ['/refs/a.png', '/refs/b.png'] }),
        createImageNode('image1', { prompt: 'a street at night' }),
      ],
      edges: [edge('el1', 'image1', 'out', 'reference')],
      onNodeDataPatch,
    });

    expect(result.success).toBe(true);
    expect(invokeCalls('replicate_upload_file')).toEqual([]);
    expect(onNodeDataPatch).not.toHaveBeenCalled();
    expect(result.nodeOutputs.el1.out.images).toEqual([
      { value: '/refs/a.png', portableValue: 'data:image/png;base64,/refs/a.png' },
      { value: '/refs/b.png', portableValue: 'data:image/png;base64,/refs/b.png' },
    ]);
    expect(mockRunPrepared.mock.calls[0][0].input).toEqual({
      prompt: 'a street at night\n\nMara: a woman in a yellow raincoat',
      image_url: 'data:image/png;base64,/refs/a.png',
      image_urls: ['data:image/png;base64,/refs/a.png', 'data:image/png;base64,/refs/b.png'],
    });
  });

  it('adds connected images before its own, with their portable form', async () => {
    stubProvider(() => ({ values: ['https://fal.media/generated.png'] }));
    const nodes = [
      createMediaNode('media1', { mediaPath: 'https://example.com/photo.png' }),
      createImageNode('gen1'),
      createElementNode('el1', { images: ['https://example.com/own.png'] }),
    ];

    const result = await executeWorkflow({
      nodes,
      edges: [edge('media1', 'el1'), edge('gen1', 'el1')],
    });

    expect(result.nodeOutputs.el1.out.images).toEqual([
      { value: 'https://example.com/photo.png', portableValue: 'https://example.com/photo.png' },
      { value: 'https://fal.media/generated.png' },
      { value: 'https://example.com/own.png', portableValue: 'https://example.com/own.png' },
    ]);
  });

  it('takes every image of a connected list', async () => {
    stubProvider((prepared) => ({ values: [`https://fal.media/${promptOf(prepared)}.png`] }));

    const result = await executeWorkflow({
      nodes: [
        createListNode('list1', { items: 'front\nside' }),
        createListImageNode('views'),
        createElementNode('el1'),
      ],
      edges: [edge('list1', 'views'), edge('views', 'el1')],
    });

    expect(result.nodeOutputs.el1.out.images).toEqual([
      { value: 'https://fal.media/front.png' },
      { value: 'https://fal.media/side.png' },
    ]);
  });

  it('does not take connected text, video or chips for images', async () => {
    stubProvider(echoProvider);

    const result = await executeWorkflow({
      nodes: [createTextNode('text1'), createChipNode('chip1'), createElementNode('el1')],
      edges: [edge('text1', 'el1'), edge('chip1', 'el1')],
    });

    expect(result.nodeOutputs.el1.out.images).toEqual([]);
  });

  it('asks a media node feeding it for the form its own consumers need', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({
      read_file_as_base64: 'data:image/png;base64,PHOTO',
    });
    stubProvider(echoProvider);
    const media = createMediaNode('media1', {
      mediaPath: '/local/photo.png',
      replicateUrl: 'https://api.replicate.com/v1/files/photo',
      replicateExpiresAt: '2099-01-01T00:00:00Z',
      uploadedMediaPath: '/local/photo.png',
    });

    const result = await executeWorkflow({
      nodes: [media, createElementNode('el1'), createImageNode('image1')],
      edges: [edge('media1', 'el1'), edge('el1', 'image1', 'out', 'reference')],
    });

    // The image node runs on fal.ai, which cannot read a Replicate file URL.
    expect(result.nodeOutputs.el1.out.images).toEqual([
      {
        value: 'https://api.replicate.com/v1/files/photo',
        portableValue: 'data:image/png;base64,PHOTO',
      },
    ]);
    expect(mockRunPrepared.mock.calls[0][0].input.image_urls).toEqual([
      'data:image/png;base64,PHOTO',
    ]);
  });

  it('gives every item of a list the same element', async () => {
    stubProvider(echoProvider);

    await executeWorkflow({
      nodes: [
        createListNode('list1', { items: '@Mara waits\n@Mara runs' }),
        createElementNode('el1', { images: ['https://example.com/mara.png'] }),
        createListImageNode('image1'),
      ],
      edges: [edge('list1', 'image1'), edge('el1', 'image1', 'out', 'reference')],
    });

    expect(mockRunPrepared.mock.calls.map(([prepared]) => prepared.input)).toEqual([
      {
        prompt: 'Mara (a woman in a yellow raincoat) waits',
        image_url: 'https://example.com/mara.png',
        image_urls: ['https://example.com/mara.png'],
      },
      {
        prompt: 'Mara (a woman in a yellow raincoat) runs',
        image_url: 'https://example.com/mara.png',
        image_urls: ['https://example.com/mara.png'],
      },
    ]);
  });
});

describe('executeWorkflow: local media tools', () => {
  const allExist = ({ paths }) => paths.map(() => true);
  const clip = (id, url, x = 0, y = 0) =>
    at(createMediaNode(id, { mediaType: 'video', mediaPath: url }), x, y);

  describe('extract-frame', () => {
    it('runs the tool on the connected clip and publishes the file it wrote', async () => {
      routeInvoke({ media_extract_frame: { path: '/out/frame.png' } });
      const onNodeStart = vi.fn();
      const onNodeComplete = vi.fn();
      const onNodeProgress = vi.fn();
      const tool = createToolNode('frame1', 'extract-frame', { position: 'first' });
      const nodes = [clip('clip1', 'https://example.com/clip.mp4'), tool];

      const result = await executeWorkflow({
        nodes,
        edges: [edge('clip1', 'frame1')],
        onNodeStart,
        onNodeComplete,
        onNodeProgress,
      });

      expect(result.success).toBe(true);
      const request = {
        input: 'https://example.com/clip.mp4',
        position: 'first',
        timeSeconds: null,
        outputFolder: null,
        filename: null,
      };
      expect(invokeCalls('media_extract_frame')).toEqual([{ request }]);
      expect(result.nodeOutputs.frame1).toEqual({
        out: {
          type: 'image',
          value: '/out/frame.png',
          localValue: '/out/frame.png',
          metadata: { localPath: '/out/frame.png' },
        },
      });
      expect(onNodeStart).toHaveBeenCalledWith(tool);
      expect(onNodeComplete).toHaveBeenCalledWith(tool, result.nodeOutputs.frame1, {
        requestKey: hashRequest({ command: 'media_extract_frame', request }),
      });
      expect(onNodeProgress).not.toHaveBeenCalled();
    });

    it('extracts a frame from a local clip without uploading it to Replicate', async () => {
      useSettingsStore.setState({ replicateApiKey: 'r8_test' });
      routeInvoke({
        read_file_as_base64: 'data:video/mp4;base64,CLIP',
        media_extract_frame: { path: '/out/frame.png' },
      });

      await executeWorkflow({
        nodes: [clip('clip1', '/local/clip.mp4'), createToolNode('frame1', 'extract-frame')],
        edges: [edge('clip1', 'frame1')],
      });

      expect(invokeCalls('replicate_upload_file')).toEqual([]);
      expect(invokeCalls('media_extract_frame')[0].request.input).toBe('/local/clip.mp4');
    });

    it('fails with the tool’s own message', async () => {
      routeInvoke({
        media_extract_frame: () => {
          throw 'ffmpeg was not found';
        },
      });
      const onNodeError = vi.fn();

      const result = await executeWorkflow({
        nodes: [
          clip('clip1', 'https://example.com/clip.mp4'),
          createToolNode('frame1', 'extract-frame'),
        ],
        edges: [edge('clip1', 'frame1')],
        onNodeError,
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('ffmpeg was not found');
      expect(onNodeError).toHaveBeenCalledTimes(1);
    });

    it('fails without a clip, before the tool is called', async () => {
      routeInvoke({});

      const result = await executeWorkflow({
        nodes: [createToolNode('frame1', 'extract-frame')],
        edges: [],
      });

      expect(result.error).toBe('Extract Frame: connect a video.');
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('uploads the frame for a Replicate consumer and hands it the upload', async () => {
      useSettingsStore.setState({ replicateApiKey: 'r8_test' });
      routeInvoke({
        media_extract_frame: { path: '/out/frame.png' },
        replicate_upload_file: UPLOAD_RESPONSE,
      });
      stubProvider(echoProvider);
      const onNodeDataPatch = vi.fn();
      const tool = createToolNode('frame1', 'extract-frame');

      const result = await executeWorkflow({
        nodes: [
          clip('clip1', 'https://example.com/clip.mp4'),
          tool,
          createVideoNode('video1', { model: 'owner/video-model', prompt: 'continue' }),
        ],
        edges: [edge('clip1', 'frame1'), edge('frame1', 'video1', 'out', 'start-frame')],
        onNodeDataPatch,
      });

      expect(result.success).toBe(true);
      expect(invokeCalls('replicate_upload_file')).toEqual([
        { filePath: '/out/frame.png', filename: 'frame.png', contentType: 'image/png' },
      ]);
      expect(result.nodeOutputs.frame1.out).toEqual({
        type: 'image',
        value: 'https://api.replicate.com/v1/files/file-123',
        localValue: '/out/frame.png',
        metadata: { localPath: '/out/frame.png' },
      });
      expect(onNodeDataPatch).toHaveBeenCalledWith(tool, {
        uploads: {
          '/out/frame.png': {
            url: 'https://api.replicate.com/v1/files/file-123',
            id: 'file-123',
            expiresAt: '2099-01-01T00:00:00Z',
          },
        },
      });
      expect(mockRunPrepared.mock.calls[0][0].input).toEqual({
        prompt: 'continue',
        image: 'https://api.replicate.com/v1/files/file-123',
      });
    });

    it('hands a consumer on another provider the frame as a data URL', async () => {
      routeInvoke({
        media_extract_frame: { path: '/out/frame.png' },
        read_file_as_base64: 'data:image/png;base64,FRAME',
      });
      stubProvider(echoProvider);

      const result = await executeWorkflow({
        nodes: [
          clip('clip1', 'https://example.com/clip.mp4'),
          createToolNode('frame1', 'extract-frame'),
          createVideoNode('video1', { prompt: 'continue' }),
        ],
        edges: [edge('clip1', 'frame1'), edge('frame1', 'video1', 'out', 'start-frame')],
      });

      expect(result.nodeOutputs.frame1.out).toEqual({
        type: 'image',
        value: '/out/frame.png',
        portableValue: 'data:image/png;base64,FRAME',
        localValue: '/out/frame.png',
        metadata: { localPath: '/out/frame.png' },
      });
      expect(mockRunPrepared.mock.calls[0][0].input).toEqual({
        prompt: 'continue',
        image_url: 'data:image/png;base64,FRAME',
      });
    });

    it('runs once per clip of a list, one after another, and publishes a list of files', async () => {
      const running = [];
      let inFlight = 0;
      routeInvoke({
        media_extract_frame: async ({ request }) => {
          inFlight += 1;
          running.push(inFlight);
          await new Promise((resolve) => setTimeout(resolve, 2));
          inFlight -= 1;
          return { path: `/out/${request.filename}` };
        },
      });
      stubProvider((prepared) => ({ values: [`https://fal.media/${promptOf(prepared)}.mp4`] }));
      const onNodeProgress = vi.fn();
      const onNodeComplete = vi.fn();
      const tool = createToolNode('frame1', 'extract-frame', { filename: 'frame.png' });
      const nodes = [
        createListNode('list1', { items: 'a\nb\nc' }),
        createVideoNode('video1', { prompt: '' }),
        tool,
      ];

      const result = await executeWorkflow({
        nodes,
        edges: [edge('list1', 'video1'), edge('video1', 'frame1', 'video-out', 'in')],
        onNodeProgress,
        onNodeComplete,
      });

      expect(result.success).toBe(true);
      const requests = invokeCalls('media_extract_frame').map((args) => args.request);
      expect(requests.map((request) => [request.input, request.filename])).toEqual([
        ['https://fal.media/a.mp4', 'frame-1.png'],
        ['https://fal.media/b.mp4', 'frame-2.png'],
        ['https://fal.media/c.mp4', 'frame-3.png'],
      ]);
      expect(running).toEqual([1, 1, 1]);
      expect(result.nodeOutputs.frame1.out).toEqual({
        type: 'image',
        value: '/out/frame-1.png',
        localValue: '/out/frame-1.png',
        isList: true,
        values: ['/out/frame-1.png', '/out/frame-2.png', '/out/frame-3.png'],
        localValues: ['/out/frame-1.png', '/out/frame-2.png', '/out/frame-3.png'],
        metadata: { localPath: '/out/frame-1.png' },
      });
      expect(
        onNodeProgress.mock.calls.filter(([node]) => node === tool).map(([, progress]) => progress)
      ).toEqual([
        { completed: 0, total: 3 },
        { completed: 1, total: 3 },
        { completed: 2, total: 3 },
        { completed: 3, total: 3 },
      ]);
      const itemKeys = requests.map((request) =>
        hashRequest({ command: 'media_extract_frame', request })
      );
      const [, , meta] = onNodeComplete.mock.calls.find(([node]) => node === tool);
      expect(meta).toEqual({ requestKey: hashRequest({ list: itemKeys }), itemKeys, isList: true });
    });

    it('names the item that failed in a list', async () => {
      let calls = 0;
      routeInvoke({
        media_extract_frame: () => {
          calls += 1;
          if (calls === 2) throw new Error('the clip has no frames');
          return { path: `/out/frame-${calls}.png` };
        },
      });
      stubProvider((prepared) => ({ values: [`https://fal.media/${promptOf(prepared)}.mp4`] }));

      const result = await executeWorkflow({
        nodes: [
          createListNode('list1', { items: 'a\nb\nc' }),
          createVideoNode('video1', { prompt: '' }),
          createToolNode('frame1', 'extract-frame'),
        ],
        edges: [edge('list1', 'video1'), edge('video1', 'frame1', 'video-out', 'in')],
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Item 2 of 3: the clip has no frames');
      // The third clip is not processed after the failure.
      expect(invokeCalls('media_extract_frame')).toHaveLength(2);
    });

    it('publishes list frames with portable values for a consumer on another provider', async () => {
      let calls = 0;
      routeInvoke({
        media_extract_frame: () => ({ path: `/out/frame-${++calls}.png` }),
        read_file_as_base64: ({ filePath }) => `data:image/png;base64,${filePath}`,
      });
      stubProvider((prepared) => ({ values: [`https://fal.media/${promptOf(prepared)}.mp4`] }));

      const result = await executeWorkflow({
        nodes: [
          createListNode('list1', { items: 'a\nb' }),
          createVideoNode('video1', { prompt: '' }),
          createToolNode('frame1', 'extract-frame'),
          createVideoNode('video2', { prompt: 'continue' }),
        ],
        edges: [
          edge('list1', 'video1'),
          edge('video1', 'frame1', 'video-out', 'in'),
          edge('frame1', 'video2', 'out', 'start-frame'),
        ],
      });

      expect(result.success).toBe(true);
      expect(result.nodeOutputs.frame1.out.portableValues).toEqual([
        'data:image/png;base64,/out/frame-1.png',
        'data:image/png;base64,/out/frame-2.png',
      ]);
      const continued = mockRunPrepared.mock.calls
        .map(([prepared]) => prepared.input)
        .filter((input) => input.prompt === 'continue');
      expect(continued).toEqual([
        { prompt: 'continue', image_url: 'data:image/png;base64,/out/frame-1.png' },
        { prompt: 'continue', image_url: 'data:image/png;base64,/out/frame-2.png' },
      ]);
    });
  });

  describe('trim-clip and add-audio', () => {
    it('trim-clip sends the start and length and publishes a video', async () => {
      routeInvoke({ media_trim: { path: '/out/trim.mp4' } });

      const result = await executeWorkflow({
        nodes: [
          clip('clip1', 'https://example.com/clip.mp4'),
          createToolNode('trim1', 'trim-clip', { startSeconds: 1, durationSeconds: 3 }),
        ],
        edges: [edge('clip1', 'trim1')],
      });

      expect(invokeCalls('media_trim')).toEqual([
        {
          request: {
            input: 'https://example.com/clip.mp4',
            startSeconds: 1,
            durationSeconds: 3,
            outputFolder: null,
            filename: null,
          },
        },
      ]);
      expect(result.nodeOutputs.trim1.out).toEqual({
        type: 'video',
        value: '/out/trim.mp4',
        localValue: '/out/trim.mp4',
        metadata: { localPath: '/out/trim.mp4' },
      });
    });

    it('add-audio puts the connected track on the connected clip', async () => {
      routeInvoke({ media_add_audio: { path: '/out/scored.mp4' } });
      stubProvider(() => ({ values: ['https://fal.media/music.mp3'] }));

      const result = await executeWorkflow({
        nodes: [
          clip('clip1', 'https://example.com/clip.mp4'),
          createAudioNode('music'),
          createToolNode('score', 'add-audio', { mode: 'mix', destinationFolder: '/exports' }),
        ],
        edges: [edge('clip1', 'score'), edge('music', 'score', 'out', 'audio-in')],
      });

      expect(result.success).toBe(true);
      expect(invokeCalls('media_add_audio')).toEqual([
        {
          request: {
            video: 'https://example.com/clip.mp4',
            audio: 'https://fal.media/music.mp3',
            mode: 'mix',
            outputFolder: '/exports',
            filename: null,
          },
        },
      ]);
      expect(result.nodeOutputs.score.out.type).toBe('video');
    });

    it('add-audio fails without an audio track', async () => {
      routeInvoke({});

      const result = await executeWorkflow({
        nodes: [
          clip('clip1', 'https://example.com/clip.mp4'),
          createToolNode('score', 'add-audio'),
        ],
        edges: [edge('clip1', 'score')],
      });

      expect(result.error).toBe('Add Audio: connect an audio track.');
    });

    it('a tool reads the file another tool wrote, not a download', async () => {
      useSettingsStore.setState({ replicateApiKey: 'r8_test' });
      routeInvoke({
        media_trim: { path: '/out/trim.mp4' },
        media_extract_frame: { path: '/out/frame.png' },
      });

      const result = await executeWorkflow({
        nodes: [
          clip('clip1', 'https://example.com/clip.mp4'),
          createToolNode('trim1', 'trim-clip'),
          createToolNode('frame1', 'extract-frame'),
        ],
        edges: [edge('clip1', 'trim1'), edge('trim1', 'frame1')],
      });

      expect(result.success).toBe(true);
      expect(invokeCalls('media_extract_frame')[0].request.input).toBe('/out/trim.mp4');
      // No provider reads these files, so nothing is uploaded.
      expect(invokeCalls('replicate_upload_file')).toEqual([]);
    });
  });

  describe('join-clips', () => {
    it('joins the connected clips top to bottom on the canvas, whatever the edge order', async () => {
      routeInvoke({ media_join: { path: '/out/joined.mp4' } });
      const nodes = [
        clip('bottom', 'https://example.com/bottom.mp4', 0, 600),
        clip('top', 'https://example.com/top.mp4', 0, 100),
        clip('middle', 'https://example.com/middle.mp4', 0, 300),
        createToolNode('join1', 'join-clips', { filename: 'final.mp4' }),
      ];

      const result = await executeWorkflow({
        nodes,
        edges: [edge('bottom', 'join1'), edge('top', 'join1'), edge('middle', 'join1')],
      });

      expect(result.success).toBe(true);
      expect(invokeCalls('media_join')).toEqual([
        {
          request: {
            inputs: [
              'https://example.com/top.mp4',
              'https://example.com/middle.mp4',
              'https://example.com/bottom.mp4',
            ],
            outputFolder: null,
            filename: 'final.mp4',
          },
        },
      ]);
      expect(result.nodeOutputs.join1.out).toEqual({
        type: 'video',
        value: '/out/joined.mp4',
        localValue: '/out/joined.mp4',
        metadata: { localPath: '/out/joined.mp4' },
      });
    });

    it('joins clips on the same row left to right', async () => {
      routeInvoke({ media_join: { path: '/out/joined.mp4' } });
      const nodes = [
        clip('third', 'https://example.com/3.mp4', 2200, 80),
        clip('first', 'https://example.com/1.mp4', 560, 80),
        clip('second', 'https://example.com/2.mp4', 1380, 80),
        createToolNode('join1', 'join-clips'),
      ];

      await executeWorkflow({
        nodes,
        edges: [edge('third', 'join1'), edge('first', 'join1'), edge('second', 'join1')],
      });

      expect(invokeCalls('media_join')[0].request.inputs).toEqual([
        'https://example.com/1.mp4',
        'https://example.com/2.mp4',
        'https://example.com/3.mp4',
      ]);
    });

    it('joins every clip of a list in list order, as one job', async () => {
      routeInvoke({ media_join: { path: '/out/joined.mp4' } });
      stubProvider((prepared) => ({ values: [`https://fal.media/${promptOf(prepared)}.mp4`] }));
      const onNodeProgress = vi.fn();
      const onNodeComplete = vi.fn();
      const join = createToolNode('join1', 'join-clips');
      const nodes = [
        createListNode('list1', { items: 'c\na\nb' }),
        at(createVideoNode('video1', { prompt: '' }), 0, 0),
        join,
      ];

      const result = await executeWorkflow({
        nodes,
        edges: [edge('list1', 'video1'), edge('video1', 'join1', 'video-out', 'in')],
        onNodeProgress,
        onNodeComplete,
      });

      expect(result.success).toBe(true);
      expect(invokeCalls('media_join')).toHaveLength(1);
      expect(invokeCalls('media_join')[0].request.inputs).toEqual([
        'https://fal.media/c.mp4',
        'https://fal.media/a.mp4',
        'https://fal.media/b.mp4',
      ]);
      expect(result.nodeOutputs.join1.out).not.toHaveProperty('isList');
      expect(onNodeProgress.mock.calls.filter(([node]) => node === join)).toEqual([]);
      const [, , meta] = onNodeComplete.mock.calls.find(([node]) => node === join);
      expect(Object.keys(meta)).toEqual(['requestKey']);
    });

    it('fails with fewer than two clips', async () => {
      routeInvoke({});

      const result = await executeWorkflow({
        nodes: [clip('only', 'https://example.com/1.mp4'), createToolNode('join1', 'join-clips')],
        edges: [edge('only', 'join1')],
      });

      expect(result.error).toBe('Join Clips: connect at least two clips.');
    });
  });

  describe('reusing stored tool results', () => {
    const edges = [edge('clip1', 'frame1')];
    const freshNodes = (toolData = {}) => [
      clip('clip1', 'https://example.com/clip.mp4'),
      createToolNode('frame1', 'extract-frame', toolData),
    ];
    const storedNodes = async (toolData = {}) => {
      routeInvoke({ media_extract_frame: { path: '/out/frame.png' } });
      const stored = await runAndStore(freshNodes(toolData), edges);
      mockInvoke.mockClear();
      return stored;
    };

    it('reuses the stored file when the job is unchanged and the file still exists', async () => {
      const stored = await storedNodes();
      expect(stored[1].data.output).toBe('/out/frame.png');
      routeInvoke({ media_files_exist: allExist });
      const onNodeStart = vi.fn();
      const onNodeSkip = vi.fn();
      const onNodeComplete = vi.fn();

      const result = await executeWorkflow({
        nodes: stored,
        edges,
        onNodeStart,
        onNodeSkip,
        onNodeComplete,
      });

      expect(result.success).toBe(true);
      expect(invokeCalls('media_files_exist')).toEqual([{ paths: ['/out/frame.png'] }]);
      expect(invokeCalls('media_extract_frame')).toEqual([]);
      expect(result.reusedNodes).toEqual(['frame1']);
      expect(onNodeSkip).toHaveBeenCalledWith(stored[1], 'reused');
      expect(onNodeStart.mock.calls.map(([node]) => node.id)).toEqual(['clip1']);
      expect(onNodeComplete.mock.calls.map(([node]) => node.id)).toEqual(['clip1']);
      expect(result.nodeOutputs.frame1.out).toEqual({
        type: 'image',
        value: '/out/frame.png',
        localValue: '/out/frame.png',
        metadata: { localPath: '/out/frame.png' },
      });
    });

    it('runs the tool again when the stored file is gone', async () => {
      const stored = await storedNodes();
      routeInvoke({
        media_files_exist: ({ paths }) => paths.map(() => false),
        media_extract_frame: { path: '/out/frame-new.png' },
      });

      const result = await executeWorkflow({ nodes: stored, edges });

      expect(invokeCalls('media_extract_frame')).toHaveLength(1);
      expect(result.reusedNodes).toEqual([]);
      expect(result.nodeOutputs.frame1.out.value).toBe('/out/frame-new.png');
    });

    it('runs the tool again when the files cannot be checked', async () => {
      const stored = await storedNodes();
      routeInvoke({
        media_files_exist: () => {
          throw new Error('not available');
        },
        media_extract_frame: { path: '/out/frame-new.png' },
      });

      const result = await executeWorkflow({ nodes: stored, edges });

      expect(result.success).toBe(true);
      expect(invokeCalls('media_extract_frame')).toHaveLength(1);
    });

    it('runs the tool again when the check answers for a different number of files', async () => {
      const stored = await storedNodes();
      routeInvoke({
        media_files_exist: () => [],
        media_extract_frame: { path: '/out/frame-new.png' },
      });

      await executeWorkflow({ nodes: stored, edges });

      expect(invokeCalls('media_extract_frame')).toHaveLength(1);
    });

    it('runs the tool again when its settings changed, without checking the old file', async () => {
      const stored = await storedNodes({ position: 'last' });
      routeInvoke({ media_extract_frame: { path: '/out/frame-new.png' } });
      const edited = [stored[0], { ...stored[1], data: { ...stored[1].data, position: 'first' } }];

      const result = await executeWorkflow({ nodes: edited, edges });

      expect(result.success).toBe(true);
      expect(invokeCalls('media_files_exist')).toEqual([]);
      expect(invokeCalls('media_extract_frame')).toHaveLength(1);
    });

    it('runs the tool again when its input changed', async () => {
      const stored = await storedNodes();
      routeInvoke({ media_extract_frame: { path: '/out/frame-new.png' } });
      const edited = [clip('clip1', 'https://example.com/other.mp4'), stored[1]];

      await executeWorkflow({ nodes: edited, edges });

      expect(invokeCalls('media_extract_frame')).toHaveLength(1);
    });

    it('runs the tool again when it is forced or reuse is off', async () => {
      const stored = await storedNodes();
      routeInvoke({
        media_files_exist: allExist,
        media_extract_frame: { path: '/out/frame-new.png' },
      });

      await executeWorkflow({ nodes: stored, edges, forceNodeIds: ['frame1'] });
      await executeWorkflow({ nodes: stored, edges, reuseOutputs: false });

      expect(invokeCalls('media_extract_frame')).toHaveLength(2);
      expect(invokeCalls('media_files_exist')).toEqual([]);
    });

    it('does not reuse a tool result that has no recorded request hash', async () => {
      const stored = await storedNodes();
      routeInvoke({
        media_files_exist: allExist,
        media_extract_frame: { path: '/out/frame-new.png' },
      });
      const unkeyed = [
        stored[0],
        { ...stored[1], data: { ...stored[1].data, outputKey: undefined } },
      ];

      await executeWorkflow({ nodes: unkeyed, edges, reuseUnkeyedOutputs: true });

      expect(invokeCalls('media_extract_frame')).toHaveLength(1);
    });

    it('still publishes a reused file to the provider that consumes it', async () => {
      useSettingsStore.setState({ replicateApiKey: 'r8_test' });
      const stored = await storedNodes();
      routeInvoke({ media_files_exist: allExist, replicate_upload_file: UPLOAD_RESPONSE });
      stubProvider(echoProvider);
      const nodes = [...stored, createVideoNode('video1', { model: 'owner/video-model' })];

      const result = await executeWorkflow({
        nodes,
        edges: [...edges, edge('frame1', 'video1', 'out', 'start-frame')],
      });

      expect(result.reusedNodes).toEqual(['frame1']);
      expect(invokeCalls('replicate_upload_file')).toHaveLength(1);
      expect(mockRunPrepared.mock.calls[0][0].input.image).toBe(
        'https://api.replicate.com/v1/files/file-123'
      );
    });

    it('reuses every file of a list result', async () => {
      let calls = 0;
      routeInvoke({ media_extract_frame: () => ({ path: `/out/frame-${++calls}.png` }) });
      stubProvider((prepared) => ({ values: [`https://fal.media/${promptOf(prepared)}.mp4`] }));
      const nodes = [
        createListNode('list1', { items: 'a\nb' }),
        createVideoNode('video1', { prompt: '' }),
        createToolNode('frame1', 'extract-frame'),
      ];
      const listEdges = [edge('list1', 'video1'), edge('video1', 'frame1', 'video-out', 'in')];
      const stored = await runAndStore(nodes, listEdges);
      expect(stored[2].data.outputs).toEqual(['/out/frame-1.png', '/out/frame-2.png']);
      mockInvoke.mockClear();
      routeInvoke({ media_files_exist: allExist });

      const result = await executeWorkflow({ nodes: stored, edges: listEdges });

      expect(invokeCalls('media_files_exist')).toEqual([
        { paths: ['/out/frame-1.png', '/out/frame-2.png'] },
      ]);
      expect(result.reusedNodes).toEqual(['video1', 'frame1']);
      expect(result.nodeOutputs.frame1.out).toMatchObject({
        isList: true,
        values: ['/out/frame-1.png', '/out/frame-2.png'],
        localValues: ['/out/frame-1.png', '/out/frame-2.png'],
      });
    });

    it('runs the whole list again when one stored file is gone', async () => {
      let calls = 0;
      routeInvoke({ media_extract_frame: () => ({ path: `/out/frame-${++calls}.png` }) });
      stubProvider((prepared) => ({ values: [`https://fal.media/${promptOf(prepared)}.mp4`] }));
      const nodes = [
        createListNode('list1', { items: 'a\nb' }),
        createVideoNode('video1', { prompt: '' }),
        createToolNode('frame1', 'extract-frame'),
      ];
      const listEdges = [edge('list1', 'video1'), edge('video1', 'frame1', 'video-out', 'in')];
      const stored = await runAndStore(nodes, listEdges);
      mockInvoke.mockClear();
      routeInvoke({
        media_files_exist: ({ paths }) => paths.map((path) => path !== '/out/frame-2.png'),
        media_extract_frame: () => ({ path: `/out/frame-${++calls}.png` }),
      });

      const result = await executeWorkflow({ nodes: stored, edges: listEdges });

      expect(invokeCalls('media_extract_frame')).toHaveLength(2);
      expect(result.nodeOutputs.frame1.out.values).toEqual([
        '/out/frame-3.png',
        '/out/frame-4.png',
      ]);
    });
  });

  describe('stopping', () => {
    it('does not start the next file of a list once the run is stopped', async () => {
      const controller = new AbortController();
      let calls = 0;
      routeInvoke({
        media_extract_frame: () => {
          calls += 1;
          controller.abort();
          return { path: `/out/frame-${calls}.png` };
        },
      });
      stubProvider((prepared) => ({ values: [`https://fal.media/${promptOf(prepared)}.mp4`] }));
      const onNodeError = vi.fn();
      const onNodeSkip = vi.fn();
      const tool = createToolNode('frame1', 'extract-frame');

      const result = await executeWorkflow({
        nodes: [
          createListNode('list1', { items: 'a\nb\nc' }),
          createVideoNode('video1', { prompt: '' }),
          tool,
        ],
        edges: [edge('list1', 'video1'), edge('video1', 'frame1', 'video-out', 'in')],
        signal: controller.signal,
        onNodeError,
        onNodeSkip,
      });

      expect(result.stopped).toBe(true);
      expect(calls).toBe(1);
      expect(onNodeError).not.toHaveBeenCalled();
      expect(onNodeSkip).toHaveBeenCalledWith(tool, 'stopped');
      expect(result.nodeOutputs.frame1).toBeUndefined();
    });
  });
});

describe('executeWorkflow: save-media with lists and local files', () => {
  const saveNode = (data = {}) => ({ id: 'save1', type: 'save-media', data });

  it('saves every item of a list, numbering the file names', async () => {
    stubProvider(echoProvider);
    const saved = [];
    routeInvoke({
      download_and_save_file: ({ filename }) => {
        saved.push(filename);
        return `/exports/${filename}`;
      },
    });

    const result = await executeWorkflow({
      nodes: [
        createListNode('list1', {
          items: 'https://x/a.png\nhttps://x/b.png\nhttps://x/c.png',
          mode: 'lines',
        }),
        createListImageNode('image1'),
        saveNode({ filename: ' shot.png ', destinationFolder: ' /exports ' }),
      ],
      edges: [edge('list1', 'image1'), edge('image1', 'save1')],
    });

    expect(result.success).toBe(true);
    expect(invokeCalls('download_and_save_file')).toEqual([
      { url: 'echo:https://x/a.png', filename: 'shot-1.png', destinationFolder: '/exports' },
      { url: 'echo:https://x/b.png', filename: 'shot-2.png', destinationFolder: '/exports' },
      { url: 'echo:https://x/c.png', filename: 'shot-3.png', destinationFolder: '/exports' },
    ]);
    expect(result.nodeOutputs.save1['success-out']).toMatchObject({
      type: 'text',
      value: '/exports/shot-1.png',
      values: ['/exports/shot-1.png', '/exports/shot-2.png', '/exports/shot-3.png'],
      success: true,
    });
  });

  it('leaves the file names to the desktop side when none is set', async () => {
    stubProvider(echoProvider);
    routeInvoke({ download_and_save_file: '/exports/auto.png' });

    await executeWorkflow({
      nodes: [
        createListNode('list1', { items: 'a\nb' }),
        createListImageNode('image1'),
        saveNode(),
      ],
      edges: [edge('list1', 'image1'), edge('image1', 'save1')],
    });

    expect(invokeCalls('download_and_save_file')).toEqual([
      { url: 'echo:a', filename: null, destinationFolder: null },
      { url: 'echo:b', filename: null, destinationFolder: null },
    ]);
  });

  it('does not number the file name of a single file, or of a list with one item', async () => {
    stubProvider(echoProvider);
    routeInvoke({ download_and_save_file: '/exports/shot.png' });

    const result = await executeWorkflow({
      nodes: [
        createListNode('list1', { items: 'only' }),
        createListImageNode('image1'),
        saveNode({ filename: 'shot.png' }),
      ],
      edges: [edge('list1', 'image1'), edge('image1', 'save1')],
    });

    expect(invokeCalls('download_and_save_file')).toEqual([
      { url: 'echo:only', filename: 'shot.png', destinationFolder: null },
    ]);
    expect(result.nodeOutputs.save1['success-out']).not.toHaveProperty('values');
  });

  it('saves only the selected result of a node with several, not every variant', async () => {
    stubProvider(() => ({ values: ['https://fal.media/a.png', 'https://fal.media/b.png'] }));
    routeInvoke({ download_and_save_file: '/exports/a.png' });

    await executeWorkflow({
      nodes: [createImageNode('image1'), saveNode()],
      edges: [edge('image1', 'save1')],
    });

    expect(invokeCalls('download_and_save_file').map((args) => args.url)).toEqual([
      'https://fal.media/a.png',
    ]);
  });

  it('copies the local file a tool wrote instead of its upload', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({
      media_extract_frame: { path: '/out/frame.png' },
      replicate_upload_file: UPLOAD_RESPONSE,
      download_and_save_file: '/exports/frame.png',
    });
    stubProvider(echoProvider);

    await executeWorkflow({
      nodes: [
        at(
          createMediaNode('clip1', {
            mediaType: 'video',
            mediaPath: 'https://example.com/clip.mp4',
          }),
          0,
          0
        ),
        createToolNode('frame1', 'extract-frame'),
        createVideoNode('video1', { model: 'owner/video-model' }),
        saveNode(),
      ],
      edges: [
        edge('clip1', 'frame1'),
        edge('frame1', 'video1', 'out', 'start-frame'),
        edge('frame1', 'save1'),
      ],
    });

    // The tool's output value is the Replicate upload; the save uses the file itself.
    expect(invokeCalls('download_and_save_file').map((args) => args.url)).toEqual([
      '/out/frame.png',
    ]);
  });

  it('copies the local file of a media node instead of downloading its upload', async () => {
    useSettingsStore.setState({ replicateApiKey: 'r8_test' });
    routeInvoke({ download_and_save_file: '/exports/photo.png' });

    await executeWorkflow({
      nodes: [
        createMediaNode('media1', {
          mediaPath: '/local/photo.png',
          replicateUrl: 'https://api.replicate.com/v1/files/earlier',
          replicateExpiresAt: '2099-01-01T00:00:00Z',
          uploadedMediaPath: '/local/photo.png',
        }),
        saveNode(),
      ],
      edges: [edge('media1', 'save1')],
    });

    expect(invokeCalls('download_and_save_file').map((args) => args.url)).toEqual([
      '/local/photo.png',
    ]);
  });

  it('saves every local file of a tool’s list result', async () => {
    let calls = 0;
    routeInvoke({
      media_extract_frame: () => ({ path: `/out/frame-${++calls}.png` }),
      download_and_save_file: ({ url }) => `/exports${url}`,
    });
    stubProvider((prepared) => ({ values: [`https://fal.media/${promptOf(prepared)}.mp4`] }));

    const result = await executeWorkflow({
      nodes: [
        createListNode('list1', { items: 'a\nb' }),
        createVideoNode('video1', { prompt: '' }),
        createToolNode('frame1', 'extract-frame'),
        saveNode({ filename: 'still' }),
      ],
      edges: [
        edge('list1', 'video1'),
        edge('video1', 'frame1', 'video-out', 'in'),
        edge('frame1', 'save1'),
      ],
    });

    expect(invokeCalls('download_and_save_file')).toEqual([
      { url: '/out/frame-1.png', filename: 'still-1', destinationFolder: null },
      { url: '/out/frame-2.png', filename: 'still-2', destinationFolder: null },
    ]);
    expect(result.nodeOutputs.save1['success-out'].values).toEqual([
      '/exports/out/frame-1.png',
      '/exports/out/frame-2.png',
    ]);
  });

  it('reports the failure when one file of a list cannot be saved', async () => {
    stubProvider(echoProvider);
    let calls = 0;
    routeInvoke({
      download_and_save_file: () => {
        calls += 1;
        if (calls === 2) throw new Error('disk full');
        return '/exports/ok.png';
      },
    });

    const result = await executeWorkflow({
      nodes: [createListNode('list1'), createListImageNode('image1'), saveNode()],
      edges: [edge('list1', 'image1'), edge('image1', 'save1')],
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Failed to save file: disk full');
    expect(calls).toBe(2);
  });
});

describe('executeWorkflow: rerunWhenUnchanged with lists and tools', () => {
  it('runs a reused tool again when nothing else ran either', async () => {
    routeInvoke({ media_extract_frame: { path: '/out/frame.png' } });
    const edges = [edge('clip1', 'frame1')];
    const stored = await runAndStore(
      [
        at(
          createMediaNode('clip1', {
            mediaType: 'video',
            mediaPath: 'https://example.com/clip.mp4',
          }),
          0,
          0
        ),
        createToolNode('frame1', 'extract-frame'),
      ],
      edges
    );
    mockInvoke.mockClear();
    routeInvoke({
      media_files_exist: ({ paths }) => paths.map(() => true),
      media_extract_frame: { path: '/out/frame-again.png' },
    });
    const onNodeSkip = vi.fn();

    const result = await executeWorkflow({
      nodes: stored,
      edges,
      rerunWhenUnchanged: true,
      onNodeSkip,
    });

    expect(result.success).toBe(true);
    expect(invokeCalls('media_extract_frame')).toHaveLength(1);
    expect(result.reusedNodes).toEqual([]);
    expect(result.nodeOutputs.frame1.out.value).toBe('/out/frame-again.png');
    // The media node does not depend on any result: it keeps its output.
    expect(onNodeSkip).toHaveBeenCalledWith(stored[0], 'cached');
  });

  it('does not start over when a tool really ran', async () => {
    stubProvider(echoProvider);
    routeInvoke({ media_extract_frame: { path: '/out/frame.png' } });
    const edges = [edge('video1', 'frame1', 'video-out', 'in')];
    const stored = await runAndStore(
      [createVideoNode('video1'), createToolNode('frame1', 'extract-frame')],
      edges
    );
    mockInvoke.mockClear();
    mockRunPrepared.mockClear();
    routeInvoke({ media_extract_frame: { path: '/out/frame-first.png' } });
    const edited = [stored[0], { ...stored[1], data: { ...stored[1].data, position: 'first' } }];

    const result = await executeWorkflow({ nodes: edited, edges, rerunWhenUnchanged: true });

    expect(result.success).toBe(true);
    expect(result.reusedNodes).toEqual(['video1']);
    expect(mockRunPrepared).not.toHaveBeenCalled();
    expect(invokeCalls('media_extract_frame')).toHaveLength(1);
  });

  it('carries over a list of typed-in items but runs again a list fed by a generated text', async () => {
    stubProvider((prepared) =>
      prepared.mode === 'chat' ? { values: ['shot A\nshot B'] } : echoProvider(prepared)
    );
    const nodes = [
      createListNode('typed', { items: 'one\ntwo' }),
      createListImageNode('fromTyped'),
      createTextNode('writer'),
      createListNode('written', { items: '' }),
      createListImageNode('fromWritten'),
    ];
    const edges = [
      edge('typed', 'fromTyped'),
      edge('writer', 'written'),
      edge('written', 'fromWritten'),
    ];
    const stored = await runAndStore(nodes, edges);
    mockRunPrepared.mockClear();
    stubProvider((prepared) =>
      prepared.mode === 'chat' ? { values: ['shot C\nshot D\nshot E'] } : echoProvider(prepared)
    );
    const onNodeStart = vi.fn();
    const onNodeSkip = vi.fn();

    const result = await executeWorkflow({
      nodes: stored,
      edges,
      rerunWhenUnchanged: true,
      onNodeStart,
      onNodeSkip,
    });

    expect(result.success).toBe(true);
    const starts = onNodeStart.mock.calls.map(([node]) => node.id);
    // The typed list ran once and kept its result for the second pass...
    expect(starts.filter((id) => id === 'typed')).toHaveLength(1);
    expect(onNodeSkip).toHaveBeenCalledWith(stored[0], 'cached');
    // ...the list that depends on the writer ran in both passes, the second time on new text.
    expect(starts.filter((id) => id === 'written')).toHaveLength(2);
    expect(result.nodeOutputs.written.out.values).toEqual(['shot C', 'shot D', 'shot E']);
    expect(result.nodeOutputs.fromWritten.out.values).toEqual([
      'echo:shot C',
      'echo:shot D',
      'echo:shot E',
    ]);
    expect(result.nodeOutputs.fromTyped.out.values).toEqual(['echo:one', 'echo:two']);
    expect(result.reusedNodes).toEqual([]);
  });

  it('saves the files of a list once, with the new results, when everything is generated again', async () => {
    stubProvider((prepared) => ({ values: [`old:${promptOf(prepared)}`] }));
    routeInvoke({ download_and_save_file: '/saved.png' });
    const nodes = [
      createListNode('list1', { items: 'a\nb' }),
      createListImageNode('image1'),
      { id: 'save1', type: 'save-media', data: {} },
    ];
    const edges = [edge('list1', 'image1'), edge('image1', 'save1')];
    const stored = await runAndStore(nodes, edges);
    mockInvoke.mockClear();
    routeInvoke({ download_and_save_file: '/saved.png' });
    stubProvider((prepared) => ({ values: [`new:${promptOf(prepared)}`] }));

    const result = await executeWorkflow({ nodes: stored, edges, rerunWhenUnchanged: true });

    expect(result.success).toBe(true);
    expect(invokeCalls('download_and_save_file').map((args) => args.url)).toEqual([
      'new:a',
      'new:b',
    ]);
  });
});
