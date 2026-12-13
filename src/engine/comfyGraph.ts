import type { PreparedRequest } from './types';

export type ComfyGraph = Record<
  string,
  {
    class_type: string;
    inputs: Record<string, unknown>;
    _meta?: { title?: string };
  }
>;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function isComfyGraph(raw: unknown): raw is ComfyGraph {
  return (
    record(raw) &&
    Object.keys(raw).length > 0 &&
    Object.entries(raw).every(
      ([id, node]) =>
        !!id.trim() &&
        record(node) &&
        typeof node.class_type === 'string' &&
        !!node.class_type.trim() &&
        record(node.inputs)
    )
  );
}

export function parseComfyGraph(raw: unknown): ComfyGraph {
  if (!isComfyGraph(raw)) {
    throw new Error('Import a ComfyUI workflow saved with File → Export (API).');
  }
  return raw;
}

type Field = { value: string; label: string };

export function comfyFields(graph: ComfyGraph) {
  const prompts: Field[] = [];
  const negativePrompts: Field[] = [];
  const seeds: Field[] = [];
  const outputs: Field[] = [];
  const customOutputs: Field[] = [];
  const positive = new Set<string>();
  const negative = new Set<string>();
  for (const { inputs } of Object.values(graph)) {
    if (Array.isArray(inputs.positive)) positive.add(String(inputs.positive[0]));
    if (Array.isArray(inputs.negative)) negative.add(String(inputs.negative[0]));
  }
  for (const [id, node] of Object.entries(graph)) {
    const title = node._meta?.title;
    const label = ((typeof title === 'string' && title.trim()) || node.class_type) + ' #' + id;
    for (const [key, value] of Object.entries(node.inputs)) {
      const field = { value: id + '.' + key, label: label + ' · ' + key };
      if (typeof value === 'string' && /^(text|prompt|text_g|text_l)$/.test(key)) {
        if (positive.has(id) || (!negative.has(id) && /positive/i.test(label))) {
          prompts.unshift(field);
        } else if (negative.has(id) || /negative/i.test(label)) negativePrompts.push(field);
        else prompts.push(field);
      }
      if (typeof value === 'number' && (key === 'seed' || key === 'noise_seed')) seeds.push(field);
    }
    if (node.class_type === 'SaveImage') outputs.unshift({ value: id, label });
    else if (node.class_type === 'PreviewImage') outputs.push({ value: id, label });
    else if ('images' in node.inputs) customOutputs.push({ value: id, label });
  }
  return {
    prompts: prompts.concat(negativePrompts),
    seeds,
    outputs: outputs.concat(customOutputs),
  };
}

export function prepareComfyRequest(
  data: Record<string, unknown>,
  model: string,
  prompt: string,
  baseUrl: string
): Extract<PreparedRequest, { mode: 'comfyui' }> {
  const graph = { ...parseComfyGraph(data.comfyGraph) };
  const { prompts, seeds, outputs } = comfyFields(graph);
  const outputId = data.outputId;
  if (typeof outputId !== 'string' || !outputs.some((field) => field.value === outputId)) {
    throw new Error(
      'Select a ComfyUI image output. Add Save Image or Preview Image before exporting.'
    );
  }

  // Only literal fields can be overridden. Preserve links and the imported graph for other list items.
  function bind(fields: Field[], field: unknown, value: string | number | undefined, name: string) {
    if (!field && value === undefined) return;
    if (typeof field !== 'string' || !fields.some((option) => option.value === field)) {
      throw new Error('Select a ComfyUI ' + name + ' field.');
    }
    const split = field.lastIndexOf('.');
    const id = field.slice(0, split);
    const key = field.slice(split + 1);
    const node = graph[id];
    if (value !== undefined) graph[id] = { ...node, inputs: { ...node.inputs, [key]: value } };
    return graph[id].inputs[key];
  }

  const text = bind(prompts, data.promptField, prompt.trim() ? prompt : undefined, 'prompt');
  const seed = String(data.seed ?? '').trim();
  if (seed && (!/^\d+$/.test(seed) || !Number.isSafeInteger(Number(seed)))) {
    throw new Error('Use a whole seed between 0 and ' + Number.MAX_SAFE_INTEGER + '.');
  }
  bind(seeds, data.seedField, seed ? Number(seed) : undefined, 'seed');
  for (const node of Object.values(graph)) {
    for (const value of [node.inputs.seed, node.inputs.noise_seed]) {
      if (typeof value === 'number' && !Number.isSafeInteger(value)) {
        throw new Error(
          'A ComfyUI seed exceeds JavaScript precision. Override it or export a smaller seed.'
        );
      }
    }
  }
  const server = baseUrl.trim().replace(/\/+$/, '');
  if (server) {
    const invalid =
      'Use an HTTP(S) ComfyUI URL without credentials, query or fragment in Settings.';
    let url: URL;
    try {
      url = new URL(server);
    } catch {
      throw new Error(invalid);
    }
    if (!/^https?:\/\//i.test(server) || url.username || url.password || /[?#]/.test(server)) {
      throw new Error(invalid);
    }
  }
  return {
    mode: 'comfyui',
    provider: 'comfyui',
    model,
    outputType: 'image',
    server,
    graph,
    outputId,
    prompt: typeof text === 'string' ? text : '',
  };
}
