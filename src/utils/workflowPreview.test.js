import { beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { executeWorkflow, previewWorkflow } from './workflowExecutor';
import { useSettingsStore } from '../stores/useSettingsStore';
import { runPreparedRequest } from '../engine/providers';
import { emit } from './eventBus';

vi.mock('../engine/providers', () => ({ runPreparedRequest: vi.fn() }));

const node = (id, type, data = {}) => ({ id, type, data, position: { x: 0, y: 0 } });
const edge = (source, target, sourceHandle = 'out') => ({
  source,
  target,
  sourceHandle,
  targetHandle: 'in',
});
const image = (id) => node(id, 'image', { model: 'fal-ai/flux/dev', prompt: 'test' });
const text = (id) => node(id, 'text', { model: 'ollama/test', provider: 'ollama', prompt: 'test' });
const media = node('source', 'media', { mediaPath: '/photo.png', mediaType: 'image' });

beforeEach(() => {
  vi.clearAllMocks();
  useSettingsStore.setState({
    replicateApiKey: 'test',
    falApiKey: 'test',
    ollamaBaseUrl: 'http://localhost:11434',
  });
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === 'media_files_exist') return args.paths.map((p) => p !== '/missing');
    if (cmd === 'media_tools_status') return { available: true };
    if (cmd === 'read_file_as_base64') return 'data:image/png;base64,private';
    throw new Error(cmd);
  });
  runPreparedRequest.mockImplementation(async (req) => ({
    values: ['https://image.test/' + req.input.prompt],
  }));
});

it('matches actual calls for selected items, refuses stale selections and never dispatches outputs', async () => {
  const list = node('list', 'list', {
    items: Array.from({ length: 12 }, (_, i) => 'shot ' + i).join('\n'),
    maxItems: 12,
  });
  const shots = image('shots');
  const scope = { nodes: [list, shots], edges: [edge('list', 'shots')] };
  await executeWorkflow({
    ...scope,
    onNodeComplete: (n, output, meta) => {
      if (n === shots) {
        Object.assign(n.data, {
          outputs: output.out.values,
          outputItemKeys: meta.itemKeys,
          outputKey: meta.requestKey,
          outputIsList: true,
        });
      }
    },
  });
  expect(runPreparedRequest).toHaveBeenCalledTimes(12);
  vi.clearAllMocks();
  const selected = {
    ...scope,
    selection: { nodeId: 'shots', indices: [1, 5, 11] },
    forceNodeIds: ['shots'],
  };
  const plan = await previewWorkflow(selected);
  expect(plan.errors).toEqual([]);
  expect(plan.rows).toMatchObject([{ cached: 9, generate: 3, detail: 'Generate items 2, 6, 12' }]);
  expect((await previewWorkflow({ ...scope, reuseOutputs: false })).rows[0].generate).toBe(12);
  expect(runPreparedRequest).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
  await executeWorkflow(selected);
  expect(runPreparedRequest).toHaveBeenCalledTimes(3);
  list.data.items = 'other';
  expect((await previewWorkflow(selected)).errors.join()).toMatch(/changed/);
});

it('reads interrupted batch checkpoints without saving or charging', async () => {
  const shots = image('shots');
  const scope = {
    nodes: [node('list', 'list', { items: 'A\nB' }), shots],
    edges: [edge('list', 'shots')],
  };
  const saved = [];
  await executeWorkflow({
    ...scope,
    onNodeDataPatch: (n, patch) => Object.assign(n.data, patch),
    batchStore: {
      load: async () => [],
      save: async (n, req, value, id, key) => saved.push({ key, value, time: Date.now() }),
    },
  });
  expect(saved).toHaveLength(2);
  runPreparedRequest.mockClear();
  const plan = await previewWorkflow({ ...scope, loadBatch: async () => [saved[0]] });
  expect(plan.rows).toMatchObject([{ cached: 1, generate: 1, detail: 'Generate items 2' }]);
  expect(runPreparedRequest).not.toHaveBeenCalled();
});

it('checks keys only when a request would run and detects incompatible inputs', async () => {
  useSettingsStore.setState({ falApiKey: '' });
  const cached = image('cached');
  cached.data.output = 'https://cached.test/img';
  const plan = await previewWorkflow({ nodes: [cached], edges: [], reuseUnkeyedOutputs: true });
  expect(plan.errors).toEqual([]);
  expect(plan.rows[0].cached).toBe(1);
  const broken = await previewWorkflow({
    nodes: [
      image('new'),
      text('invalid'),
      node('video', 'media', { mediaType: 'video', mediaPath: 'https://clip.test/movie' }),
    ],
    edges: [edge('video', 'invalid')],
  });
  expect(broken.errors.join()).toContain('fal.ai API key');
  expect(broken.errors.join()).toContain('video inputs');
});

it('lists only actual local transfers, including element references, without uploading files', async () => {
  const replicate = node('rep', 'image', {
    model: 'prunaai/p-image',
    provider: 'replicate',
    prompt: 'photo',
  });
  const element = node('style', 'element', { images: ['/style.png'] });
  const scope = {
    nodes: [media, element, replicate, image('fal')],
    edges: [edge('source', 'rep'), edge('source', 'fal'), edge('style', 'rep')],
  };
  const plan = await previewWorkflow(scope);
  expect(plan.errors).toEqual([]);
  expect(plan.uploads).toHaveLength(3);
  expect(plan.uploads).toEqual(
    expect.arrayContaining([
      { path: '/photo.png', provider: 'Replicate' },
      { path: '/photo.png', provider: 'fal.ai' },
      { path: '/style.png', provider: 'Replicate' },
    ])
  );
  expect(JSON.stringify(plan)).not.toContain('base64');
  expect(invoke.mock.calls.map(([cmd]) => cmd)).not.toContain('replicate_upload_file');
  expect(runPreparedRequest).not.toHaveBeenCalled();
});

it('uses a saved copy of expired media only for consumers that need it', async () => {
  const cached = image('previous');
  cached.data.output = 'https://replicate.delivery/expired';
  const scope = {
    nodes: [cached, image('next')],
    edges: [edge('previous', 'next')],
    reuseUnkeyedOutputs: true,
    findCopies: async () => ({ [cached.data.output]: '/copy.png' }),
  };
  const plan = await previewWorkflow(scope);
  expect(plan.rows).toMatchObject([{ cached: 1 }, { generate: 1 }]);
  expect(plan.uploads).toEqual([{ path: '/copy.png', provider: 'fal.ai' }]);
  expect((await previewWorkflow({ ...scope, findCopies: async () => ({}) })).rows[0].generate).toBe(
    1
  );
});

it('checks local inputs and counts tool jobs and saves without performing them', async () => {
  const plan = await previewWorkflow({
    nodes: [
      node('clip', 'media', { mediaType: 'video', mediaPath: '/missing' }),
      node('frame', 'extract-frame', { title: 'Frame' }),
      image('next'),
      node('save', 'save-media'),
    ],
    edges: [edge('clip', 'frame'), edge('frame', 'next'), edge('frame', 'save')],
  });
  expect(plan.errors).toEqual(['Missing file — /missing']);
  expect(plan.rows.map((row) => row.local)).toEqual([1, 0, 1]);
  expect(plan.uploads).toEqual([{ path: 'Output of Frame', provider: 'fal.ai' }]);
  expect(invoke.mock.calls.map(([cmd]) => cmd)).not.toContain('download_and_save_file');
  expect(invoke.mock.calls.map(([cmd]) => cmd)).not.toContain('media_extract_frame');
  expect(runPreparedRequest).not.toHaveBeenCalled();
});

it('marks variable list counts and totals as uncertain', async () => {
  const plan = await previewWorkflow({
    nodes: [text('idea'), node('list', 'list', { maxItems: 5 }), image('shots')],
    edges: [edge('idea', 'list'), edge('list', 'shots')],
  });
  expect(plan.errors).toEqual([]);
  expect(plan.rows).toMatchObject([{ generate: 1 }, { generate: 5, uncertain: true }]);
  expect(plan.warnings.join()).toContain('up to 5');
  expect(plan.durationMs).toBeNull();
  expect(plan.costUsd).toBeNull();
});

it('blocks dependency cycles', async () => {
  const plan = await previewWorkflow({
    nodes: [text('a'), text('b')],
    edges: [edge('a', 'b'), edge('b', 'a')],
  });
  expect(plan.errors.join()).toMatch(/cycl/i);
});

it('distinguishes a cached Replicate upload from media sent again on retry', async () => {
  const replicate = node('rep', 'image', {
    model: 'prunaai/p-image',
    provider: 'replicate',
    prompt: 'photo',
    lastRunDurationMs: 3200,
  });
  const source = node('source', 'media', {
    ...media.data,
    replicateUrl: 'https://api.replicate.com/v1/files/test',
    uploadedMediaPath: media.data.mediaPath,
  });
  const reused = await previewWorkflow({
    nodes: [source, replicate],
    edges: [edge('source', 'rep')],
  });
  expect(reused.uploads).toEqual([]);
  expect(reused.costUsd).toBe(0.005);
  expect(reused.durationMs).toBe(3200);
  const retry = await previewWorkflow({
    nodes: [source, image('fal')],
    edges: [edge('source', 'fal')],
    initialNodeOutputs: {
      source: {
        out: {
          type: 'image',
          value: source.data.replicateUrl,
          portableValue: 'data:image/png;base64,private',
          metadata: { localPath: media.data.mediaPath },
        },
      },
    },
  });
  expect(retry.uploads).toEqual([{ path: '/photo.png', provider: 'fal.ai' }]);
  expect(runPreparedRequest).not.toHaveBeenCalled();
});

it('checks FFmpeg once per preview and blocks unavailable tools', async () => {
  invoke.mockImplementation(async (cmd) => {
    if (cmd === 'media_tools_status') return { available: false };
    throw new Error(cmd);
  });
  const plan = await previewWorkflow({
    nodes: [
      node('clip', 'media', { mediaType: 'video', mediaPath: 'https://clip.test/a.mp4' }),
      node('start', 'extract-frame'),
      node('end', 'extract-frame'),
    ],
    edges: [edge('clip', 'start'), edge('clip', 'end')],
  });
  expect(plan.errors.join()).toContain('FFmpeg');
  expect(invoke.mock.calls).toEqual([['media_tools_status']]);
});

it('previews the trusted destination and downstream transfers without submitting a ComfyUI graph', async () => {
  const source = node('gpu', 'comfyui', {
    model: 'photo.json',
    comfyGraph: {
      2: { class_type: 'CLIPTextEncode', inputs: { text: 'private graph prompt' } },
      5: { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
    },
    promptField: '2.text',
    outputId: '5',
    server: 'https://untrusted.invalid',
  });
  const scope = { nodes: [source], edges: [] };
  useSettingsStore.setState({ comfyuiBaseUrl: '' });
  expect((await previewWorkflow(scope)).errors.join()).toMatch(/ComfyUI server URL/);
  useSettingsStore.setState({ comfyuiBaseUrl: 'http://gpu.invalid:8188' });
  const plan = await previewWorkflow(scope);
  expect(plan.errors).toEqual([]);
  expect(plan.rows).toMatchObject([{ provider: 'ComfyUI', generate: 1 }]);
  expect(plan.warnings.join()).toContain('http://gpu.invalid:8188');
  expect(JSON.stringify(plan)).not.toMatch(/private graph prompt|untrusted/);
  expect(invoke).not.toHaveBeenCalled();
  const next = await previewWorkflow({
    nodes: [source, image('next')],
    edges: [edge('gpu', 'next')],
  });
  expect(next.uploads).toEqual([{ path: 'New image from gpu', provider: 'fal.ai' }]);
  expect(runPreparedRequest).not.toHaveBeenCalled();
});

it('only reuses ComfyUI images recorded by this gallery and still present on disk', async () => {
  useSettingsStore.setState({ comfyuiBaseUrl: 'http://gpu.invalid:8188' });
  const source = node('gpu', 'comfyui', {
    comfyGraph: { 5: { class_type: 'SaveImage', inputs: { images: ['3', 0] } } },
    outputId: '5',
  });
  const scope = { nodes: [source], edges: [] };
  runPreparedRequest.mockResolvedValueOnce({ values: ['/local.png'] });
  await executeWorkflow({
    ...scope,
    onNodeComplete: (n, output, meta) => {
      Object.assign(n.data, { output: output.out.value, outputKey: meta.requestKey });
    },
  });
  const findCopies = async (paths) => Object.fromEntries(paths.map((path) => [path, path]));
  expect((await previewWorkflow({ ...scope, findCopies })).rows[0].cached).toBe(1);
  expect((await previewWorkflow({ ...scope, findCopies: async () => ({}) })).rows[0].generate).toBe(
    1
  );
  source.data.output = '/missing';
  expect((await previewWorkflow({ ...scope, findCopies })).rows[0].generate).toBe(1);
});
