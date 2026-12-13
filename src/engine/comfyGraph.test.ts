import { describe, expect, it } from 'vitest';
import { comfyFields, parseComfyGraph, prepareComfyRequest } from './comfyGraph';
import { resolveProvider } from './providers/resolve';
import { makeVariation } from './variation';

const graph = {
  '1': { class_type: 'CLIPTextEncode', inputs: { text: 'blur' } },
  '2': { class_type: 'CLIPTextEncode', inputs: { text: 'red' } },
  '3': { class_type: 'KSampler', inputs: { seed: 17, negative: ['1', 0], positive: ['2', 0] } },
  '4': { class_type: 'PreviewImage', inputs: { images: ['3', 0] } },
  '5': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: ['7', 0] } },
};
const data = { comfyGraph: graph, promptField: '2.text', seedField: '3.seed', outputId: '5' };
const server = 'http://gpu.invalid:8188';
const prepare = (changes = {}, prompt = '') =>
  prepareComfyRequest({ ...data, ...changes }, 'photo.json', prompt, server + '/');

describe('ComfyUI API workflows', () => {
  it.each([
    {},
    { nodes: [], links: [] },
    { prompt: graph },
    { 1: { class_type: 'Bad', inputs: [] } },
  ])('rejects invalid API exports', (raw) => {
    expect(() => parseComfyGraph(raw)).toThrow('Export (API)');
  });

  it('prefers the positive prompt and saved output, excluding linked fields', () => {
    const fields = comfyFields(graph);
    expect(fields.prompts.map((p) => p.value)).toEqual(['2.text', '1.text']);
    expect(fields.outputs.map((p) => p.value)).toEqual(['5', '4']);
    expect(fields.seeds.map((p) => p.value)).toEqual(['3.seed']);
    expect(resolveProvider({ kind: 'comfyui', model: 'fal-ai/test', explicit: 'replicate' })).toBe(
      'comfyui'
    );
  });

  it('isolates list items, supports zero and keeps the graph out of variation data', () => {
    const first = prepare({ seed: '0' }, 'blue');
    expect(first.graph['3'].inputs.seed).toBe(0);
    expect(first.graph['2'].inputs.text).toBe('blue');
    expect(first.graph['1'].inputs.text).toBe('blur');
    expect(prepare()).toMatchObject({
      server,
      prompt: 'red',
      graph: { '3': { inputs: { seed: 17 } } },
    });
    expect(makeVariation({ id: 'c', type: 'comfyui', data }, first)).toEqual({ prompt: 'blue' });
  });

  it('rejects stale mappings, unsafe seeds and URLs containing credentials', () => {
    expect(() => prepare({ promptField: '6.text' }, 'x')).toThrow(/prompt field/);
    expect(() => prepare({ outputId: '3' })).toThrow(/output/);
    for (const seed of ['-1', '1.5', '9007199254740993']) {
      expect(() => prepare({ seed })).toThrow(/seed/);
    }
    expect(() =>
      prepareComfyRequest(data, 'photo.json', '', 'https://user:pass@gpu.invalid')
    ).toThrow(/credentials/);
  });
});
