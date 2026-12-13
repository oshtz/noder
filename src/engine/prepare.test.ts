import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useSettingsStore } from '../stores/useSettingsStore';
import { clearFalSchemaCache } from '../utils/falSchema';
import {
  fetchModelSchema,
  type NormalizedInput,
  type NormalizedSchema,
} from '../utils/replicateSchemaCache';
import {
  GENERATION_NODE_TYPES,
  collectChipValues,
  collectInputsByType,
  collectRoleInputs,
  getOutputDataType,
  isGenerationNode,
  prepareNodeRequest,
  type GenerationNode,
  type GenerationNodeData,
  type NodeInputs,
} from './prepare';

// Keep the real schema mapping; only the network fetch is replaced.
vi.mock('../utils/replicateSchemaCache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/replicateSchemaCache')>()),
  fetchModelSchema: vi.fn(),
}));

const mockFetchSchema = vi.mocked(fetchModelSchema);

const SETTINGS_DEFAULTS = {
  replicateApiKey: '',
  falApiKey: '',
  openRouterApiKey: '',
  openaiApiKey: '',
  anthropicApiKey: '',
  geminiApiKey: '',
  defaultTextModel: 'openai/gpt-4o-mini',
  defaultImageModel: 'black-forest-labs/flux-2-klein-4b',
  defaultUpscalerModel: 'recraft-ai/recraft-crisp-upscale',
  defaultVideoModel: 'lightricks/ltx-2-fast',
  defaultAudioModel: 'google/lyria-2',
};

const node = (type: string, data: GenerationNodeData = {}): GenerationNode => ({
  id: `${type}-1`,
  type,
  data,
});

const makeSchema = (inputs: Record<string, Partial<NormalizedInput>>): NormalizedSchema => ({
  modelId: 'schema-model',
  inputs: Object.fromEntries(
    Object.entries(inputs).map(([name, def], index) => [
      name,
      { required: false, order: index, ...def },
    ])
  ),
  outputs: {},
  required: [],
});

const textInput = (value: string) => ({ type: 'text', value });
const imageInput = (value: string, portableValue?: string) => ({
  type: 'image',
  value,
  ...(portableValue ? { portableValue } : {}),
});
const videoInput = (value: string) => ({ type: 'video', value });
const audioInput = (value: string) => ({ type: 'audio', value });
const elementInput = (
  name: string,
  description: string,
  images: { value: string; portableValue?: string }[] = []
) => ({ type: 'element', value: description || name, name, description, images });
const chipInput = (chipId: string, value: string) => ({
  type: 'text',
  value,
  isChip: true,
  chipId,
});

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  useSettingsStore.setState(SETTINGS_DEFAULTS);
  mockFetchSchema.mockReset();
  // By default no schema is available, so Replicate requests use the basic field names.
  mockFetchSchema.mockRejectedValue(new Error('schema unavailable'));
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

// =============================================================================
// Helpers
// =============================================================================

describe('isGenerationNode / getOutputDataType', () => {
  it('recognises the node types that call a provider', () => {
    expect([...GENERATION_NODE_TYPES].sort()).toEqual([
      'audio',
      'comfyui',
      'image',
      'text',
      'upscaler',
      'video',
    ]);
    for (const type of ['text', 'image', 'comfyui', 'upscaler', 'video', 'audio']) {
      expect(isGenerationNode({ type })).toBe(true);
    }
    for (const type of ['media', 'chip', 'display-text', 'markdown', 'save-media', '']) {
      expect(isGenerationNode({ type })).toBe(false);
    }
    expect(isGenerationNode({})).toBe(false);
  });

  it('maps each node kind to the type of data it produces', () => {
    expect(getOutputDataType('text')).toBe('text');
    expect(getOutputDataType('comfyui')).toBe('image');
    expect(getOutputDataType('image')).toBe('image');
    expect(getOutputDataType('upscaler')).toBe('image');
    expect(getOutputDataType('video')).toBe('video');
    expect(getOutputDataType('audio')).toBe('audio');
  });
});

describe('collectInputsByType', () => {
  it('groups single and multiple connections by data type', () => {
    const inputs: NodeInputs = {
      in: [textInput('first'), imageInput('a.png'), textInput('second')],
      video: videoInput('v.mp4'),
      audio: audioInput('a.wav'),
    };

    expect(collectInputsByType(inputs)).toEqual({
      text: ['first', 'second'],
      image: ['a.png'],
      video: ['v.mp4'],
      audio: ['a.wav'],
    });
  });

  it('leaves chips out', () => {
    expect(
      collectInputsByType({ in: [chipInput('HERO', 'knight'), textInput('a prompt')] }).text
    ).toEqual(['a prompt']);
  });

  it('ignores inputs with an unknown or missing type', () => {
    expect(
      collectInputsByType({
        a: { type: 'model', value: 'x' },
        b: { value: 'no type' },
      })
    ).toEqual({ text: [], image: [], video: [], audio: [] });
  });

  it('converts values to strings', () => {
    expect(
      collectInputsByType({
        in: [{ type: 'text', value: 42 }, { type: 'text', value: null }, { type: 'text' }],
      }).text
    ).toEqual(['42', '', '']);
  });

  it('uses the value by default and the portable value when asked', () => {
    const inputs: NodeInputs = {
      in: [
        imageInput('https://api.replicate.com/v1/files/abc', 'data:image/png;base64,AAAA'),
        imageInput('https://example.com/plain.png'),
      ],
    };

    expect(collectInputsByType(inputs).image).toEqual([
      'https://api.replicate.com/v1/files/abc',
      'https://example.com/plain.png',
    ]);
    expect(collectInputsByType(inputs, { portable: true }).image).toEqual([
      'data:image/png;base64,AAAA',
      'https://example.com/plain.png',
    ]);
  });

  it('ignores inputs of an unknown type', () => {
    expect(
      collectInputsByType({
        in: [
          { type: 'toString', value: 'x' },
          { type: 'model3d', value: 'y' },
        ],
      })
    ).toEqual({ text: [], image: [], video: [], audio: [] });
  });

  it('falls back to the value when the portable value is null', () => {
    expect(
      collectInputsByType(
        { in: { type: 'image', value: 'a.png', portableValue: null } },
        { portable: true }
      ).image
    ).toEqual(['a.png']);
  });
});

describe('collectChipValues', () => {
  it('maps chip ids to their content', () => {
    expect(
      collectChipValues({
        in: [chipInput('HERO', 'knight'), textInput('ignored')],
        other: chipInput('PLACE', 'castle'),
      })
    ).toEqual({ HERO: 'knight', PLACE: 'castle' });
  });

  it('skips chips without an id', () => {
    expect(collectChipValues({ in: { type: 'text', value: 'x', isChip: true } })).toEqual({});
  });
});

// =============================================================================
// prepareNodeRequest
// =============================================================================

describe('collectInputsByType with role ports and elements', () => {
  it('leaves out whatever is connected to a role port', () => {
    expect(
      collectInputsByType({
        in: [textInput('a prompt'), imageInput('general.png')],
        'start-frame': imageInput('start.png'),
        'end-frame': imageInput('end.png'),
        reference: [imageInput('ref.png')],
      })
    ).toEqual({ text: ['a prompt'], image: ['general.png'], video: [], audio: [] });
  });

  it('leaves out elements, whatever port they are connected to', () => {
    expect(
      collectInputsByType({
        in: [elementInput('Mara', 'a woman', [{ value: 'mara.png' }]), textInput('a prompt')],
      })
    ).toEqual({ text: ['a prompt'], image: [], video: [], audio: [] });
  });
});

describe('collectRoleInputs', () => {
  it('finds nothing when nothing is connected for a purpose', () => {
    expect(collectRoleInputs({})).toEqual({
      roles: { references: [], optionalReferences: [] },
      elements: [],
    });
    expect(collectRoleInputs({ in: [textInput('a prompt'), imageInput('general.png')] })).toEqual({
      roles: { references: [], optionalReferences: [] },
      elements: [],
    });
  });

  it('reads the start frame, the end frame and the references from their ports', () => {
    expect(
      collectRoleInputs({
        'start-frame': imageInput('start.png'),
        'end-frame': imageInput('end.png'),
        reference: [imageInput('ref-a.png'), imageInput('ref-b.png')],
      })
    ).toEqual({
      roles: {
        startFrame: 'start.png',
        endFrame: 'end.png',
        references: ['ref-a.png', 'ref-b.png'],
        optionalReferences: [],
      },
      elements: [],
    });
  });

  it('keeps the first image when several are connected to a frame port', () => {
    const { roles } = collectRoleInputs({
      'start-frame': [imageInput('first.png'), imageInput('second.png')],
      'end-frame': [imageInput('last-a.png'), imageInput('last-b.png')],
    });

    expect(roles).toEqual({
      startFrame: 'first.png',
      endFrame: 'last-a.png',
      references: [],
      optionalReferences: [],
    });
  });

  it('ignores anything on a role port that is not an image', () => {
    const { roles } = collectRoleInputs({
      'start-frame': textInput('not an image'),
      'end-frame': videoInput('clip.mp4'),
      reference: [audioInput('voice.wav'), imageInput('ref.png')],
    });

    expect(roles).toEqual({ references: ['ref.png'], optionalReferences: [] });
  });

  it('ignores chips and images without a value', () => {
    const { roles } = collectRoleInputs({
      'start-frame': { type: 'image', value: 'chip.png', isChip: true, chipId: 'X' },
      reference: [imageInput(''), { type: 'image', value: null }],
    });

    expect(roles).toEqual({ references: [], optionalReferences: [] });
  });

  it('uses the portable form of role images only when asked', () => {
    const inputs: NodeInputs = {
      'start-frame': imageInput('https://replicate/start', 'data:image/png;base64,START'),
      reference: imageInput('https://replicate/ref', 'data:image/png;base64,REF'),
      'end-frame': imageInput('https://example.com/end.png'),
    };

    expect(collectRoleInputs(inputs).roles).toEqual({
      startFrame: 'https://replicate/start',
      endFrame: 'https://example.com/end.png',
      references: ['https://replicate/ref'],
      optionalReferences: [],
    });
    expect(collectRoleInputs(inputs, { portable: true }).roles).toEqual({
      startFrame: 'data:image/png;base64,START',
      endFrame: 'https://example.com/end.png',
      references: ['data:image/png;base64,REF'],
      optionalReferences: [],
    });
  });

  it('reads an element’s name, description and images; the images are optional references', () => {
    expect(
      collectRoleInputs({
        reference: elementInput('Mara', 'a woman in a yellow raincoat', [
          { value: 'mara-1.png' },
          { value: 'mara-2.png' },
        ]),
      })
    ).toEqual({
      roles: { references: [], optionalReferences: ['mara-1.png', 'mara-2.png'] },
      elements: [{ name: 'Mara', description: 'a woman in a yellow raincoat' }],
    });
  });

  it('reads an element connected to any port, not only the reference port', () => {
    const { roles, elements } = collectRoleInputs({
      in: elementInput('Mara', 'a woman', [{ value: 'mara.png' }]),
      'start-frame': elementInput('Rex', 'a dog', [{ value: 'rex.png' }]),
    });

    expect(elements).toEqual([
      { name: 'Mara', description: 'a woman' },
      { name: 'Rex', description: 'a dog' },
    ]);
    // An element is never a start frame, even on that port.
    expect(roles).toEqual({ references: [], optionalReferences: ['mara.png', 'rex.png'] });
  });

  it('keeps plain references apart from element images, each in connection order', () => {
    const { roles } = collectRoleInputs({
      reference: [
        imageInput('style.png'),
        elementInput('Mara', 'a woman', [{ value: 'mara.png' }]),
        imageInput('location.png'),
      ],
    });

    expect(roles.references).toEqual(['style.png', 'location.png']);
    expect(roles.optionalReferences).toEqual(['mara.png']);
  });

  it('uses the portable form of element images when asked and skips empty ones', () => {
    const element = elementInput('Mara', 'a woman', [
      { value: 'https://replicate/mara', portableValue: 'data:image/png;base64,MARA' },
      { value: '' },
      { value: 'https://example.com/mara-2.png' },
    ]);

    expect(collectRoleInputs({ reference: element }).roles.optionalReferences).toEqual([
      'https://replicate/mara',
      'https://example.com/mara-2.png',
    ]);
    expect(
      collectRoleInputs({ reference: element }, { portable: true }).roles.optionalReferences
    ).toEqual(['data:image/png;base64,MARA', 'https://example.com/mara-2.png']);
  });

  it('falls back to the payload value for an element without a description field', () => {
    const { elements } = collectRoleInputs({
      reference: { type: 'element', name: 'Mara', value: 'a woman in a raincoat' },
    });

    expect(elements).toEqual([{ name: 'Mara', description: 'a woman in a raincoat' }]);
  });

  it('accepts an element without images or a name', () => {
    expect(
      collectRoleInputs({ reference: { type: 'element', description: 'film grain' } })
    ).toEqual({
      roles: { references: [], optionalReferences: [] },
      elements: [{ name: '', description: 'film grain' }],
    });
  });
});

describe('prepareNodeRequest', () => {
  describe('validation', () => {
    it('text: needs a prompt', async () => {
      await expect(prepareNodeRequest(node('text', { prompt: '' }), {})).rejects.toThrow(
        'No prompt provided'
      );
      await expect(prepareNodeRequest(node('text', { prompt: '   ' }), {})).rejects.toThrow(
        'No prompt provided'
      );
      await expect(prepareNodeRequest(node('text'), {})).rejects.toThrow('No prompt provided');
    });

    it('text: rejects video inputs', async () => {
      await expect(
        prepareNodeRequest(node('text', { prompt: 'Describe' }), { in: videoInput('v.mp4') })
      ).rejects.toThrow('Text: video inputs are not supported for this node.');
    });

    it('image: needs a prompt', async () => {
      await expect(prepareNodeRequest(node('image', { prompt: '' }), {})).rejects.toThrow(
        'No prompt provided'
      );
      await expect(
        prepareNodeRequest(node('image', { prompt: '' }), { in: imageInput('a.png') })
      ).rejects.toThrow('No prompt provided');
    });

    it('image: rejects video and audio inputs', async () => {
      const message = 'Image Generation: video/audio inputs are not supported for this node.';

      await expect(
        prepareNodeRequest(node('image', { prompt: 'a cat' }), { in: videoInput('v.mp4') })
      ).rejects.toThrow(message);
      await expect(
        prepareNodeRequest(node('image', { prompt: 'a cat' }), { in: audioInput('a.wav') })
      ).rejects.toThrow(message);
    });

    it('upscaler: needs an image', async () => {
      await expect(prepareNodeRequest(node('upscaler'), {})).rejects.toThrow(
        'Upscaler: connect an image or provide an image URL.'
      );
      await expect(prepareNodeRequest(node('upscaler', { imageUrl: '   ' }), {})).rejects.toThrow(
        'Upscaler: connect an image or provide an image URL.'
      );
      await expect(
        prepareNodeRequest(node('upscaler'), { in: textInput('a prompt is not enough') })
      ).rejects.toThrow('Upscaler: connect an image or provide an image URL.');
    });

    it('upscaler: rejects video and audio inputs', async () => {
      const message = 'Upscaler: video/audio inputs are not supported for this node.';

      await expect(
        prepareNodeRequest(node('upscaler'), { in: [imageInput('a.png'), videoInput('v.mp4')] })
      ).rejects.toThrow(message);
      await expect(
        prepareNodeRequest(node('upscaler'), { in: [imageInput('a.png'), audioInput('a.wav')] })
      ).rejects.toThrow(message);
    });

    it('video: needs a prompt, an image or a video', async () => {
      await expect(prepareNodeRequest(node('video', { prompt: '' }), {})).rejects.toThrow(
        'Video: provide a prompt or connect a video/image input'
      );
      await expect(
        prepareNodeRequest(node('video', { prompt: '' }), { in: audioInput('a.wav') })
      ).rejects.toThrow('Video: provide a prompt or connect a video/image input');
    });

    it('audio: needs a prompt', async () => {
      await expect(prepareNodeRequest(node('audio', { prompt: '' }), {})).rejects.toThrow(
        'No prompt provided'
      );
    });

    it('audio: rejects image and video inputs', async () => {
      const message = 'Audio Generation: image and video inputs are not supported.';

      for (const input of [imageInput('a.png'), videoInput('v.mp4')]) {
        await expect(
          prepareNodeRequest(node('audio', { prompt: 'calm piano' }), { in: input })
        ).rejects.toThrow(message);
      }
    });

    it('audio: a connected voice sample needs a model with an audio input', async () => {
      mockFetchSchema.mockResolvedValue(makeSchema({ prompt: { type: 'string' } }));

      await expect(
        prepareNodeRequest(node('audio', { model: 'owner/music', prompt: 'calm piano' }), {
          in: audioInput('voice.wav'),
        })
      ).rejects.toThrow('Audio Generation: model "owner/music" does not accept audio inputs.');
    });

    it('fails before any schema is fetched', async () => {
      await expect(prepareNodeRequest(node('image', { prompt: '' }), {})).rejects.toThrow();
      await expect(prepareNodeRequest(node('upscaler'), {})).rejects.toThrow();
      await expect(prepareNodeRequest(node('video'), {})).rejects.toThrow();

      expect(mockFetchSchema).not.toHaveBeenCalled();
    });
  });

  describe('prompt and chips', () => {
    const textNode = (data: GenerationNodeData): GenerationNode =>
      node('text', { model: 'openai/gpt-4o-mini', provider: 'openrouter', ...data });

    const promptOf = async (target: GenerationNode, inputs: NodeInputs): Promise<unknown> => {
      const prepared = await prepareNodeRequest(target, inputs);
      if (prepared.mode !== 'chat') throw new Error('expected a chat request');
      return prepared.chat.messages[0].content;
    };

    it('uses the node’s own prompt when no text is connected', async () => {
      expect(await promptOf(textNode({ prompt: 'own prompt' }), {})).toBe('own prompt');
    });

    it('lets connected text beat the node’s own prompt', async () => {
      expect(
        await promptOf(textNode({ prompt: 'own prompt' }), { in: textInput('connected prompt') })
      ).toBe('connected prompt');
    });

    it('uses the first connected text when several are connected', async () => {
      expect(
        await promptOf(textNode({ prompt: 'own' }), {
          in: [textInput('first'), textInput('second')],
        })
      ).toBe('first');
    });

    it('falls back to the own prompt when the connected text is empty', async () => {
      expect(await promptOf(textNode({ prompt: 'own prompt' }), { in: textInput('') })).toBe(
        'own prompt'
      );
    });

    it('runs on connected text alone', async () => {
      expect(await promptOf(textNode({ prompt: '' }), { in: textInput('connected only') })).toBe(
        'connected only'
      );
    });

    it('replaces chip placeholders in the own prompt, case-insensitively', async () => {
      expect(
        await promptOf(textNode({ prompt: 'A __HERO__ in a __place__, __HERO__ again' }), {
          in: [chipInput('HERO', 'knight'), chipInput('PLACE', 'castle')],
        })
      ).toBe('A knight in a castle, knight again');
    });

    it('replaces chip placeholders in connected text', async () => {
      expect(
        await promptOf(textNode({ prompt: 'own' }), {
          in: [textInput('Draw __HERO__'), chipInput('HERO', 'a dragon')],
        })
      ).toBe('Draw a dragon');
    });

    it('leaves unknown placeholders alone', async () => {
      expect(
        await promptOf(textNode({ prompt: '__HERO__ meets __VILLAIN__' }), {
          in: chipInput('HERO', 'knight'),
        })
      ).toBe('knight meets __VILLAIN__');
    });

    it('does not treat chip content as a connected prompt', async () => {
      expect(
        await promptOf(textNode({ prompt: 'own prompt' }), { in: chipInput('HERO', 'knight') })
      ).toBe('own prompt');

      await expect(
        prepareNodeRequest(textNode({ prompt: '' }), { in: chipInput('HERO', 'knight') })
      ).rejects.toThrow('No prompt provided');
    });

    it('replaces chip placeholders in the negative prompt', async () => {
      const prepared = await prepareNodeRequest(
        node('image', {
          model: 'fal-ai/flux/dev',
          prompt: 'a __SUBJECT__',
          negativePrompt: 'no __AVOID__',
        }),
        { in: [chipInput('SUBJECT', 'fox'), chipInput('AVOID', 'text')] }
      );

      expect(prepared).toMatchObject({
        input: { prompt: 'a fox', negative_prompt: 'no text' },
      });
    });
  });

  describe('provider resolution', () => {
    it('uses data.provider when it can run the node', async () => {
      const prepared = await prepareNodeRequest(
        node('text', {
          prompt: 'Hello',
          model: 'anthropic/claude-sonnet-4.5',
          provider: 'anthropic',
        }),
        {}
      );

      expect(prepared.provider).toBe('anthropic');
      expect(prepared.model).toBe('claude-sonnet-4-5');
      expect(prepared.mode).toBe('chat');
    });

    it('prefers data.provider over what the configured keys would pick', async () => {
      useSettingsStore.setState({ openRouterApiKey: 'sk-or', geminiApiKey: 'g-key' });

      const prepared = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'google/gemini-2.5-flash', provider: 'google' }),
        {}
      );

      expect(prepared.provider).toBe('google');
      expect(prepared.model).toBe('gemini-2.5-flash');
    });

    it('ignores a data.provider that cannot run the node type', async () => {
      const prepared = await prepareNodeRequest(
        node('video', { prompt: 'waves', model: 'owner/video-model', provider: 'openrouter' }),
        {}
      );

      expect(prepared.provider).toBe('replicate');
      expect(prepared.mode).toBe('prediction');
    });

    it('infers a local runtime from the model id, even over data.provider', async () => {
      const ollama = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'ollama/llama3.2', provider: 'openrouter' }),
        {}
      );
      expect(ollama.provider).toBe('ollama');
      expect(ollama.model).toBe('llama3.2');

      const lmstudio = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'lmstudio/qwen2.5-7b' }),
        {}
      );
      expect(lmstudio.provider).toBe('lmstudio');
      expect(lmstudio.model).toBe('qwen2.5-7b');
    });

    it('infers fal from a fal-ai/ model id, even over data.provider', async () => {
      const prepared = await prepareNodeRequest(
        node('image', { prompt: 'a cat', model: 'fal-ai/flux/dev', provider: 'replicate' }),
        {}
      );

      expect(prepared.provider).toBe('fal');
      expect(prepared.model).toBe('fal-ai/flux/dev');
      expect(mockFetchSchema).not.toHaveBeenCalled();
    });

    it('sends chat-vendor text models to OpenRouter when its key is set', async () => {
      useSettingsStore.setState({
        openRouterApiKey: 'sk-or',
        openaiApiKey: 'sk-openai',
        replicateApiKey: 'r8',
      });

      const prepared = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'openai/gpt-4o-mini' }),
        {}
      );

      expect(prepared.provider).toBe('openrouter');
      expect(prepared.model).toBe('openai/gpt-4o-mini');
    });

    it('uses the vendor’s own API when only that key is set', async () => {
      useSettingsStore.setState({ openaiApiKey: 'sk-openai' });
      const openai = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'openai/gpt-4o-mini' }),
        {}
      );
      expect(openai.provider).toBe('openai');
      expect(openai.model).toBe('gpt-4o-mini');

      useSettingsStore.setState({ ...SETTINGS_DEFAULTS, geminiApiKey: 'g-key' });
      const google = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'google/gemini-2.5-flash' }),
        {}
      );
      expect(google.provider).toBe('google');
      expect(google.model).toBe('gemini-2.5-flash');

      useSettingsStore.setState({ ...SETTINGS_DEFAULTS, anthropicApiKey: 'sk-ant' });
      const anthropic = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'anthropic/claude-3.5-haiku' }),
        {}
      );
      expect(anthropic.provider).toBe('anthropic');
      expect(anthropic.model).toBe('claude-3-5-haiku');
    });

    it('falls back to Replicate when only the Replicate key is set', async () => {
      useSettingsStore.setState({ replicateApiKey: 'r8' });

      const prepared = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'openai/gpt-4o-mini' }),
        {}
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'openai/gpt-4o-mini',
        outputType: 'text',
        input: { prompt: 'Hello' },
      });
    });

    it('defaults to OpenRouter when no key is set', async () => {
      const prepared = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'openai/gpt-4o-mini' }),
        {}
      );

      expect(prepared.provider).toBe('openrouter');
    });

    it('runs media models on Replicate by default', async () => {
      useSettingsStore.setState({ openRouterApiKey: 'sk-or', geminiApiKey: 'g-key' });

      const prepared = await prepareNodeRequest(
        node('image', { prompt: 'a cat', model: 'google/nano-banana' }),
        {}
      );

      expect(prepared.provider).toBe('replicate');
      expect(prepared.model).toBe('google/nano-banana');
    });
  });

  describe('model', () => {
    it('uses the default model from settings when the node has none', async () => {
      useSettingsStore.setState({
        anthropicApiKey: 'sk-ant',
        defaultTextModel: 'anthropic/claude-3.5-haiku',
      });

      const prepared = await prepareNodeRequest(node('text', { prompt: 'Hello' }), {});

      expect(prepared.provider).toBe('anthropic');
      expect(prepared.model).toBe('claude-3-5-haiku');
    });

    it('treats a blank model as missing', async () => {
      useSettingsStore.setState({ defaultImageModel: 'fal-ai/flux/schnell' });

      const prepared = await prepareNodeRequest(
        node('image', { prompt: 'a cat', model: '   ' }),
        {}
      );

      expect(prepared.provider).toBe('fal');
      expect(prepared.model).toBe('fal-ai/flux/schnell');
    });

    it('uses a built-in model when settings have no default either', async () => {
      useSettingsStore.setState({
        defaultTextModel: '',
        defaultImageModel: '',
        defaultUpscalerModel: '',
        defaultVideoModel: '',
        defaultAudioModel: '',
      });

      expect((await prepareNodeRequest(node('text', { prompt: 'x' }), {})).model).toBe(
        'openai/gpt-4o-mini'
      );
      expect((await prepareNodeRequest(node('image', { prompt: 'x' }), {})).model).toBe(
        'black-forest-labs/flux-2-klein-4b'
      );
      expect((await prepareNodeRequest(node('upscaler', { imageUrl: 'a.png' }), {})).model).toBe(
        'recraft-ai/recraft-crisp-upscale'
      );
      expect((await prepareNodeRequest(node('video', { prompt: 'x' }), {})).model).toBe(
        'lightricks/ltx-2-fast'
      );
      expect((await prepareNodeRequest(node('audio', { prompt: 'x' }), {})).model).toBe(
        'google/lyria-2'
      );
    });

    it('trims the model id', async () => {
      const prepared = await prepareNodeRequest(
        node('audio', { prompt: 'calm piano', model: '  meta/musicgen  ' }),
        {}
      );

      expect(prepared.model).toBe('meta/musicgen');
    });
  });

  describe('chat requests', () => {
    it('builds a plain text chat request', async () => {
      const prepared = await prepareNodeRequest(
        node('text', { prompt: 'Hello', model: 'openai/gpt-4o-mini', provider: 'openrouter' }),
        {}
      );

      expect(prepared).toEqual({
        mode: 'chat',
        provider: 'openrouter',
        model: 'openai/gpt-4o-mini',
        outputType: 'text',
        chat: { messages: [{ role: 'user', content: 'Hello' }] },
      });
    });

    it('includes the system prompt, temperature and max tokens', async () => {
      const prepared = await prepareNodeRequest(
        node('text', {
          prompt: 'Hello',
          model: 'openai/gpt-4o-mini',
          provider: 'openai',
          systemPrompt: 'You are terse.',
          temperature: 0,
          maxTokens: 256,
        }),
        {}
      );

      expect(prepared).toEqual({
        mode: 'chat',
        provider: 'openai',
        model: 'gpt-4o-mini',
        outputType: 'text',
        chat: {
          messages: [{ role: 'user', content: 'Hello' }],
          system: 'You are terse.',
          temperature: 0,
          maxTokens: 256,
        },
      });
    });

    it('omits a blank system prompt, a non-numeric temperature and non-positive max tokens', async () => {
      const prepared = await prepareNodeRequest(
        node('text', {
          prompt: 'Hello',
          model: 'openai/gpt-4o-mini',
          provider: 'openrouter',
          systemPrompt: '   ',
          temperature: '0.5' as unknown as number,
          maxTokens: 0,
        }),
        {}
      );

      expect(prepared).toMatchObject({ mode: 'chat' });
      if (prepared.mode !== 'chat') return;
      expect(prepared.chat).toEqual({ messages: [{ role: 'user', content: 'Hello' }] });
    });

    it('sends connected images as image_url parts after the prompt', async () => {
      const prepared = await prepareNodeRequest(
        node('text', {
          prompt: 'What is in these pictures?',
          model: 'openai/gpt-4o-mini',
          provider: 'openrouter',
        }),
        { in: [imageInput('https://example.com/a.png'), imageInput('https://example.com/b.png')] }
      );

      expect(prepared).toMatchObject({
        mode: 'chat',
        outputType: 'text',
        chat: {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'What is in these pictures?' },
                { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
                { type: 'image_url', image_url: { url: 'https://example.com/b.png' } },
              ],
            },
          ],
        },
      });
    });

    it('uses the portable form of connected media', async () => {
      const prepared = await prepareNodeRequest(
        node('text', { prompt: 'Describe', model: 'openai/gpt-4o-mini', provider: 'openai' }),
        {
          in: imageInput('https://api.replicate.com/v1/files/abc', 'data:image/png;base64,AAAA'),
        }
      );

      expect(prepared).toMatchObject({
        chat: {
          messages: [
            {
              content: [
                { type: 'text', text: 'Describe' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
              ],
            },
          ],
        },
      });
    });

    it('rejects audio inputs on chat providers', async () => {
      await expect(
        prepareNodeRequest(
          node('text', {
            prompt: 'Transcribe',
            model: 'openai/gpt-4o-mini',
            provider: 'openrouter',
          }),
          { in: audioInput('speech.wav') }
        )
      ).rejects.toThrow(
        'Text: audio inputs need a Replicate speech-to-text model, not OpenRouter.'
      );

      await expect(
        prepareNodeRequest(
          node('text', { prompt: '', model: 'anthropic/claude-sonnet-4.5', provider: 'anthropic' }),
          { in: audioInput('speech.wav') }
        )
      ).rejects.toThrow('Text: audio inputs need a Replicate speech-to-text model, not Anthropic.');
    });

    it('builds an image-output chat request for image nodes on OpenRouter', async () => {
      const prepared = await prepareNodeRequest(
        node('image', {
          prompt: 'a watercolor fox',
          model: 'google/gemini-2.5-flash-image',
          provider: 'openrouter',
          // Text-only settings must not leak into an image request.
          systemPrompt: 'ignored',
          temperature: 0.9,
          maxTokens: 100,
        }),
        {}
      );

      expect(prepared).toEqual({
        mode: 'chat',
        provider: 'openrouter',
        model: 'google/gemini-2.5-flash-image',
        outputType: 'image',
        chat: { messages: [{ role: 'user', content: 'a watercolor fox' }] },
      });
      expect(mockFetchSchema).not.toHaveBeenCalled();
    });

    it('sends reference images along with an OpenRouter image request', async () => {
      const prepared = await prepareNodeRequest(
        node('image', {
          prompt: 'make it night',
          model: 'google/gemini-2.5-flash-image',
          provider: 'openrouter',
        }),
        { in: imageInput('/local/photo.png', 'data:image/png;base64,PHOTO') }
      );

      expect(prepared).toMatchObject({
        outputType: 'image',
        chat: {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'make it night' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,PHOTO' } },
              ],
            },
          ],
        },
      });
    });
  });

  describe('fal.ai requests', () => {
    it('image: builds prompt, negative prompt, size, count and seed', async () => {
      const prepared = await prepareNodeRequest(
        node('image', {
          model: 'fal-ai/flux/dev',
          prompt: 'a cat',
          negativePrompt: 'blurry',
          numOutputs: 3,
          width: 1024,
          height: 768,
          seed: 42,
        }),
        {}
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        outputType: 'image',
        input: {
          prompt: 'a cat',
          negative_prompt: 'blurry',
          num_images: 3,
          image_size: { width: 1024, height: 768 },
          seed: 42,
        },
      });
    });

    it('image: leaves out optional fields that are not set', async () => {
      const prepared = await prepareNodeRequest(
        node('image', {
          model: 'fal-ai/flux/dev',
          prompt: 'a cat',
          negativePrompt: '  ',
          numOutputs: 1,
          width: 1024,
        }),
        {}
      );

      expect(prepared).toMatchObject({ provider: 'fal' });
      if (prepared.mode !== 'prediction') return;
      expect(prepared.input).toEqual({ prompt: 'a cat' });
    });

    it('image: sends one connected image as image_url', async () => {
      const prepared = await prepareNodeRequest(
        node('image', { model: 'fal-ai/flux/dev/image-to-image', prompt: 'at night' }),
        { in: imageInput('https://example.com/a.png') }
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({
        prompt: 'at night',
        image_url: 'https://example.com/a.png',
      });
    });

    it('image: sends several connected images as image_url plus image_urls', async () => {
      const prepared = await prepareNodeRequest(
        node('image', { model: 'fal-ai/nano-banana/edit', prompt: 'combine' }),
        { in: [imageInput('https://example.com/a.png'), imageInput('https://example.com/b.png')] }
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({
        prompt: 'combine',
        image_url: 'https://example.com/a.png',
        image_urls: ['https://example.com/a.png', 'https://example.com/b.png'],
      });
    });

    it('uses the portable form of connected media', async () => {
      const prepared = await prepareNodeRequest(
        node('upscaler', { model: 'fal-ai/clarity-upscaler', scale: 2 }),
        {
          in: imageInput('https://api.replicate.com/v1/files/abc', 'data:image/png;base64,AAAA'),
        }
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'fal',
        model: 'fal-ai/clarity-upscaler',
        outputType: 'image',
        input: { image_url: 'data:image/png;base64,AAAA', scale: 2 },
      });
    });

    it('upscaler: falls back to the node’s imageUrl', async () => {
      const prepared = await prepareNodeRequest(
        node('upscaler', {
          model: 'fal-ai/clarity-upscaler',
          imageUrl: ' https://example.com/a.png ',
        }),
        {}
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ image_url: 'https://example.com/a.png' });
    });

    it('video: builds prompt, media URLs and duration', async () => {
      const prepared = await prepareNodeRequest(
        node('video', {
          model: 'fal-ai/ltx-video',
          prompt: 'waves',
          duration: 5,
          fps: 24,
          seed: 7,
        }),
        {
          in: [
            imageInput('https://example.com/first-frame.png'),
            videoInput('https://example.com/v.mp4'),
            audioInput('https://example.com/a.wav'),
          ],
        }
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'fal',
        model: 'fal-ai/ltx-video',
        outputType: 'video',
        input: {
          prompt: 'waves',
          image_url: 'https://example.com/first-frame.png',
          video_url: 'https://example.com/v.mp4',
          audio_url: 'https://example.com/a.wav',
          duration: 5,
          seed: 7,
        },
      });
    });

    it('audio: builds prompt and duration', async () => {
      const prepared = await prepareNodeRequest(
        node('audio', { model: 'fal-ai/stable-audio', prompt: 'calm piano', duration: 30 }),
        {}
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'fal',
        model: 'fal-ai/stable-audio',
        outputType: 'audio',
        input: { prompt: 'calm piano', duration: 30 },
      });
    });

    it('uses data.provider "fal" for models without the fal-ai/ prefix', async () => {
      const prepared = await prepareNodeRequest(
        node('image', { model: 'some-vendor/model', provider: 'fal', prompt: 'a cat' }),
        {}
      );

      expect(prepared.provider).toBe('fal');
      expect(prepared.model).toBe('some-vendor/model');
      expect(mockFetchSchema).not.toHaveBeenCalled();
    });
  });

  describe('Replicate requests without a schema', () => {
    it('text: builds prompt and generation settings without fetching a schema', async () => {
      const prepared = await prepareNodeRequest(
        node('text', {
          model: 'meta/meta-llama-3-70b-instruct',
          prompt: 'Hello',
          systemPrompt: 'You are terse.',
          temperature: 0,
          maxTokens: 200,
        }),
        {}
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'meta/meta-llama-3-70b-instruct',
        outputType: 'text',
        input: {
          prompt: 'Hello',
          system_prompt: 'You are terse.',
          temperature: 0,
          max_tokens: 200,
        },
      });
      expect(mockFetchSchema).not.toHaveBeenCalled();
    });

    it('text: leaves out settings that are not set', async () => {
      const prepared = await prepareNodeRequest(
        node('text', {
          model: 'meta/meta-llama-3-70b-instruct',
          prompt: 'Hello',
          systemPrompt: '  ',
          maxTokens: 0,
        }),
        {}
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ prompt: 'Hello' });
    });

    it('text: sends audio alone for speech-to-text models', async () => {
      const prepared = await prepareNodeRequest(
        node('text', { model: 'openai/whisper', provider: 'replicate', prompt: '' }),
        { in: audioInput('https://example.com/speech.wav') }
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'openai/whisper',
        outputType: 'text',
        input: { audio: 'https://example.com/speech.wav' },
      });
    });

    it('text: still sends the first image when the schema cannot be fetched', async () => {
      const prepared = await prepareNodeRequest(
        node('text', { model: 'yorickvp/llava-13b', prompt: 'Describe' }),
        { in: [imageInput('https://example.com/a.png'), imageInput('https://example.com/b.png')] }
      );

      expect(mockFetchSchema).toHaveBeenCalledWith('yorickvp/llava-13b');
      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ prompt: 'Describe', image: 'https://example.com/a.png' });
    });

    it('audio: sends prompt, duration and temperature when the schema cannot be read', async () => {
      const prepared = await prepareNodeRequest(
        node('audio', { prompt: 'calm piano', duration: 20, temperature: 1 }),
        {}
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'google/lyria-2',
        outputType: 'audio',
        input: { prompt: 'calm piano', duration: 20, temperature: 1 },
      });
    });

    it('image: uses the common field names', async () => {
      const prepared = await prepareNodeRequest(
        node('image', {
          model: 'owner/image-model',
          prompt: 'a cat',
          negativePrompt: 'blurry',
          width: 1024,
          height: 768,
          numOutputs: 2,
        }),
        {}
      );

      expect(mockFetchSchema).toHaveBeenCalledWith('owner/image-model');
      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'owner/image-model',
        outputType: 'image',
        input: {
          prompt: 'a cat',
          negative_prompt: 'blurry',
          width: 1024,
          height: 768,
          num_outputs: 2,
        },
      });
    });

    it('image: sends one connected image as image and several as image_input', async () => {
      const one = await prepareNodeRequest(
        node('image', { model: 'owner/image-model', prompt: 'at night' }),
        { in: imageInput('https://example.com/a.png') }
      );
      if (one.mode !== 'prediction') throw new Error('expected a prediction');
      expect(one.input).toEqual({ prompt: 'at night', image: 'https://example.com/a.png' });

      const many = await prepareNodeRequest(
        node('image', { model: 'owner/image-model', prompt: 'combine' }),
        { in: [imageInput('https://example.com/a.png'), imageInput('https://example.com/b.png')] }
      );
      if (many.mode !== 'prediction') throw new Error('expected a prediction');
      expect(many.input).toEqual({
        prompt: 'combine',
        image_input: ['https://example.com/a.png', 'https://example.com/b.png'],
      });
    });

    it('connected text is the prompt even when the schema lists negative_prompt first', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({ negative_prompt: { type: 'string' }, prompt: { type: 'string' } })
      );

      const prepared = await prepareNodeRequest(
        node('image', { model: 'owner/image-model', prompt: 'own prompt' }),
        { in: textInput('connected prompt') }
      );

      expect((prepared as { input: Record<string, unknown> }).input).toEqual({
        prompt: 'connected prompt',
      });
    });

    it('leaves blank prompts to the model defaults', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({
          image: { type: 'string', format: 'uri' },
          prompt: { type: 'string', default: 'masterpiece' },
          negative_prompt: { type: 'string', default: 'blurry' },
          scale: { type: 'integer', default: 4 },
        })
      );

      const prepared = await prepareNodeRequest(
        node('upscaler', { model: 'owner/upscale-model', prompt: '', scale: 2 }),
        { in: imageInput('https://example.com/a.png') }
      );

      expect((prepared as { input: Record<string, unknown> }).input).toEqual({
        image: 'https://example.com/a.png',
        prompt: 'masterpiece',
        negative_prompt: 'blurry',
        scale: 2,
      });
    });

    it('image: connected text beats the own prompt', async () => {
      const prepared = await prepareNodeRequest(
        node('image', { model: 'owner/image-model', prompt: 'own prompt' }),
        { in: textInput('connected prompt') }
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ prompt: 'connected prompt' });
    });

    it('upscaler: sends the Replicate file URL, not the portable form', async () => {
      const prepared = await prepareNodeRequest(node('upscaler', { scale: 4 }), {
        in: imageInput('https://api.replicate.com/v1/files/abc', 'data:image/png;base64,AAAA'),
      });

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'recraft-ai/recraft-crisp-upscale',
        outputType: 'image',
        input: { image: 'https://api.replicate.com/v1/files/abc', scale: 4 },
      });
    });

    it('upscaler: a connected image beats the node’s imageUrl', async () => {
      const prepared = await prepareNodeRequest(
        node('upscaler', { imageUrl: 'https://example.com/fallback.png' }),
        { in: imageInput('https://example.com/connected.png') }
      );
      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ image: 'https://example.com/connected.png' });

      const fallback = await prepareNodeRequest(
        node('upscaler', { imageUrl: 'https://example.com/fallback.png' }),
        {}
      );
      if (fallback.mode !== 'prediction') throw new Error('expected a prediction');
      expect(fallback.input).toEqual({ image: 'https://example.com/fallback.png' });
    });

    it('video: builds prompt, media, duration and fps', async () => {
      const prepared = await prepareNodeRequest(
        node('video', { model: 'owner/video-model', prompt: 'waves', duration: 5, fps: 24 }),
        { in: [imageInput('https://example.com/a.png'), videoInput('https://example.com/v.mp4')] }
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'owner/video-model',
        outputType: 'video',
        input: {
          prompt: 'waves',
          image: 'https://example.com/a.png',
          video: 'https://example.com/v.mp4',
          duration: 5,
          fps: 24,
        },
      });
    });

    it('video: runs from the node’s imageUrl / videoUrl without a prompt', async () => {
      const prepared = await prepareNodeRequest(
        node('video', {
          model: 'owner/video-model',
          prompt: '',
          imageUrl: 'https://example.com/a.png',
          videoUrl: 'https://example.com/v.mp4',
        }),
        {}
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({
        image: 'https://example.com/a.png',
        video: 'https://example.com/v.mp4',
      });
    });

    it('video: sends connected audio along (lip-sync models)', async () => {
      const prepared = await prepareNodeRequest(
        node('video', { model: 'owner/video-model', prompt: 'waves', duration: 0, fps: 0 }),
        { in: [imageInput('face.png'), audioInput('a.wav')] }
      );

      expect((prepared as { input: Record<string, unknown> }).input).toEqual({
        prompt: 'waves',
        image: 'face.png',
        audio: 'a.wav',
      });
    });

    it('image: ignores the node’s imageUrl', async () => {
      const prepared = await prepareNodeRequest(
        node('image', {
          model: 'owner/image-model',
          prompt: 'a cat',
          imageUrl: 'https://example.com/a.png',
        }),
        {}
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ prompt: 'a cat' });
    });
  });

  describe('Replicate requests with a fetched schema', () => {
    const imageSchema = makeSchema({
      prompt: { type: 'string' },
      negative_prompt: { type: 'string' },
      image_input: { type: 'array', items: { type: 'string', format: 'uri' } },
      aspect_ratio: { type: 'string', default: '1:1' },
      width: { type: 'integer' },
      num_outputs: { type: 'integer', default: 1 },
      seed: { type: 'integer' },
      output_format: { type: 'string', default: 'webp' },
    });

    it('image: maps the prompt, connected images, node settings and schema defaults', async () => {
      mockFetchSchema.mockResolvedValue(imageSchema);

      const prepared = await prepareNodeRequest(
        node('image', {
          model: 'owner/image-model',
          prompt: 'own prompt',
          negativePrompt: 'blurry',
          width: 768,
          numOutputs: 2,
          seed: 7,
          title: 'not a model input',
        }),
        { in: [imageInput('https://example.com/a.png'), imageInput('https://example.com/b.png')] }
      );

      expect(mockFetchSchema).toHaveBeenCalledWith('owner/image-model');
      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'owner/image-model',
        outputType: 'image',
        input: {
          prompt: 'own prompt',
          negative_prompt: 'blurry',
          image_input: ['https://example.com/a.png', 'https://example.com/b.png'],
          aspect_ratio: '1:1',
          width: 768,
          num_outputs: 2,
          seed: 7,
          output_format: 'webp',
        },
      });
    });

    it('image: connected text beats the own prompt', async () => {
      mockFetchSchema.mockResolvedValue(imageSchema);

      const prepared = await prepareNodeRequest(
        node('image', { model: 'owner/image-model', prompt: 'own prompt' }),
        { in: textInput('connected prompt') }
      );

      expect(prepared).toMatchObject({ input: { prompt: 'connected prompt' } });
    });

    it('image: replaces chip placeholders before the prompt is mapped', async () => {
      mockFetchSchema.mockResolvedValue(imageSchema);

      const prepared = await prepareNodeRequest(
        node('image', {
          model: 'owner/image-model',
          prompt: 'a __ANIMAL__',
          negativePrompt: 'no __AVOID__',
        }),
        { in: [chipInput('ANIMAL', 'fox'), chipInput('AVOID', 'text')] }
      );

      expect(prepared).toMatchObject({ input: { prompt: 'a fox', negative_prompt: 'no text' } });
    });

    it('rejects media the model has no input for', async () => {
      mockFetchSchema.mockResolvedValue(makeSchema({ prompt: { type: 'string' } }));

      await expect(
        prepareNodeRequest(node('image', { model: 'owner/text-to-image', prompt: 'a cat' }), {
          in: imageInput('https://example.com/a.png'),
        })
      ).rejects.toThrow(
        'Image Generation: model "owner/text-to-image" does not accept image inputs.'
      );
    });

    it('lists every unsupported media type', async () => {
      mockFetchSchema.mockResolvedValue(makeSchema({ prompt: { type: 'string' } }));

      await expect(
        prepareNodeRequest(node('video', { model: 'owner/text-to-video', prompt: 'waves' }), {
          in: [imageInput('a.png'), videoInput('v.mp4'), audioInput('a.wav')],
        })
      ).rejects.toThrow('Video: model "owner/text-to-video" does not accept video, audio inputs.');
    });

    it('video: an image on the general input is rejected by a model without any image input', async () => {
      mockFetchSchema.mockResolvedValue(makeSchema({ prompt: { type: 'string' } }));

      await expect(
        prepareNodeRequest(node('video', { model: 'owner/text-to-video', prompt: 'waves' }), {
          in: imageInput('a.png'),
        })
      ).rejects.toThrow('Video: model "owner/text-to-video" does not accept image inputs.');
    });

    it('video: an image on the Start frame port needs a model with a start-frame input', async () => {
      mockFetchSchema.mockResolvedValue(makeSchema({ prompt: { type: 'string' } }));

      await expect(
        prepareNodeRequest(node('video', { model: 'owner/text-to-video', prompt: 'waves' }), {
          'start-frame': imageInput('a.png'),
        })
      ).rejects.toThrow(
        'Video: model "owner/text-to-video" has no input for a start frame. Disconnect it or pick another model.'
      );
    });

    it.each([
      ['source_image', { type: 'string', format: 'uri' }],
      ['img', { type: 'string', format: 'uri' }],
      ['photo', { type: 'string', format: 'uri' }],
    ])(
      'video: an image on the general input goes to the model’s only image field, even one named %s',
      async (field, definition) => {
        mockFetchSchema.mockResolvedValue(
          makeSchema({ prompt: { type: 'string' }, [field]: definition })
        );

        const prepared = await prepareNodeRequest(
          node('video', { model: 'owner/odd-video', prompt: 'waves' }),
          { in: imageInput('https://example.com/a.png') }
        );

        if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
        expect(prepared.input).toEqual({ prompt: 'waves', [field]: 'https://example.com/a.png' });
      }
    );

    it('video: an image on the Start frame port is never re-routed to an oddly named image field', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({ prompt: { type: 'string' }, source_image: { type: 'string', format: 'uri' } })
      );

      await expect(
        prepareNodeRequest(node('video', { model: 'owner/odd-video', prompt: 'waves' }), {
          'start-frame': imageInput('https://example.com/a.png'),
        })
      ).rejects.toThrow(
        'Video: model "owner/odd-video" has no input for a start frame. Disconnect it or pick another model.'
      );
    });

    it('video: an end frame on its port still needs a model with an end-frame input', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({ prompt: { type: 'string' }, image: { type: 'string', format: 'uri' } })
      );

      await expect(
        prepareNodeRequest(node('video', { model: 'owner/image-to-video', prompt: 'waves' }), {
          in: imageInput('https://example.com/a.png'),
          'end-frame': imageInput('https://example.com/z.png'),
        })
      ).rejects.toThrow(
        'Video: model "owner/image-to-video" has no input for an end frame. Disconnect it or pick another model.'
      );
    });

    it('video: an end frame still errors when the general image was re-routed to an odd field', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({ prompt: { type: 'string' }, source_image: { type: 'string', format: 'uri' } })
      );

      await expect(
        prepareNodeRequest(node('video', { model: 'owner/odd-video', prompt: 'waves' }), {
          in: imageInput('https://example.com/a.png'),
          'end-frame': imageInput('https://example.com/z.png'),
        })
      ).rejects.toThrow(
        'Video: model "owner/odd-video" has no input for an end frame. Disconnect it or pick another model.'
      );
    });

    it('video: the re-routed general image keeps the end frame in its own field', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({
          prompt: { type: 'string' },
          source_image: { type: 'string', format: 'uri' },
          last_frame: { type: 'string', format: 'uri' },
        })
      );

      const prepared = await prepareNodeRequest(
        node('video', { model: 'owner/odd-video', prompt: 'waves' }),
        {
          in: imageInput('https://example.com/a.png'),
          'end-frame': imageInput('https://example.com/z.png'),
        }
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({
        prompt: 'waves',
        source_image: 'https://example.com/a.png',
        last_frame: 'https://example.com/z.png',
      });
    });

    it('video: several general images are rejected by a model with one oddly named image field', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({ prompt: { type: 'string' }, source_image: { type: 'string', format: 'uri' } })
      );

      await expect(
        prepareNodeRequest(node('video', { model: 'owner/odd-video', prompt: 'waves' }), {
          in: [imageInput('https://example.com/a.png'), imageInput('https://example.com/b.png')],
        })
      ).rejects.toThrow(
        'Video: model "owner/odd-video" accepts a single image input, but 2 are connected.'
      );
    });

    it('rejects several inputs for a single-value field', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({ prompt: { type: 'string' }, image: { type: 'string', format: 'uri' } })
      );

      await expect(
        prepareNodeRequest(node('image', { model: 'owner/img2img', prompt: 'a cat' }), {
          in: [imageInput('a.png'), imageInput('b.png')],
        })
      ).rejects.toThrow(
        'Image Generation: model "owner/img2img" accepts a single image input, but 2 are connected.'
      );
    });

    it('accepts one input for a single-value field', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({ prompt: { type: 'string' }, image: { type: 'string', format: 'uri' } })
      );

      const prepared = await prepareNodeRequest(
        node('image', { model: 'owner/img2img', prompt: 'a cat' }),
        { in: imageInput('https://example.com/a.png') }
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ prompt: 'a cat', image: 'https://example.com/a.png' });
    });

    it('ignores (with a warning) an image connected to an inpainting-only model', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({
          prompt: { type: 'string' },
          image: { type: 'string', format: 'uri' },
          mask: { type: 'string', format: 'uri' },
        })
      );

      const prepared = await prepareNodeRequest(
        node('image', { model: 'owner/inpaint', prompt: 'a cat' }),
        { in: imageInput('https://example.com/a.png') }
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ prompt: 'a cat' });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('only supports inpainting'));
    });

    it('upscaler: maps the image (or the imageUrl fallback) to the schema field', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({
          image: { type: 'string', format: 'uri' },
          scale: { type: 'integer', default: 2 },
        })
      );

      const prepared = await prepareNodeRequest(
        node('upscaler', { model: 'owner/upscaler', imageUrl: 'https://example.com/a.png' }),
        {}
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'owner/upscaler',
        outputType: 'image',
        input: { image: 'https://example.com/a.png', scale: 2 },
      });
    });

    it('video: maps prompt, image and video to the schema fields', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({
          prompt: { type: 'string' },
          image: { type: 'string', format: 'uri' },
          video: { type: 'string', format: 'uri' },
          duration: { type: 'integer', default: 5 },
        })
      );

      const prepared = await prepareNodeRequest(
        node('video', { model: 'owner/video-model', prompt: 'waves', duration: 8 }),
        { in: [imageInput('https://example.com/a.png'), videoInput('https://example.com/v.mp4')] }
      );

      expect(prepared).toEqual({
        mode: 'prediction',
        provider: 'replicate',
        model: 'owner/video-model',
        outputType: 'video',
        input: {
          prompt: 'waves',
          image: 'https://example.com/a.png',
          video: 'https://example.com/v.mp4',
          duration: 8,
        },
      });
    });

    it('text: validates connected images against the schema', async () => {
      mockFetchSchema.mockResolvedValue(makeSchema({ prompt: { type: 'string' } }));

      await expect(
        prepareNodeRequest(
          node('text', { model: 'meta/meta-llama-3-70b-instruct', prompt: 'Hi' }),
          {
            in: imageInput('https://example.com/a.png'),
          }
        )
      ).rejects.toThrow(
        'Text: model "meta/meta-llama-3-70b-instruct" does not accept image inputs.'
      );
    });

    it('text: sends the image when the schema has an image field', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({ prompt: { type: 'string' }, image: { type: 'string', format: 'uri' } })
      );

      const prepared = await prepareNodeRequest(
        node('text', { model: 'yorickvp/llava-13b', prompt: 'Describe' }),
        { in: imageInput('https://example.com/a.png') }
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ prompt: 'Describe', image: 'https://example.com/a.png' });
    });
  });
});

// =============================================================================
// Roles and elements
// =============================================================================

describe('prepareNodeRequest: start frame, end frame and references', () => {
  const inputOf = async (
    target: GenerationNode,
    inputs: NodeInputs
  ): Promise<Record<string, unknown>> => {
    const prepared = await prepareNodeRequest(target, inputs);
    if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
    return prepared.input;
  };

  describe('Replicate, model inputs unknown', () => {
    it('video: sends the role images under Replicate’s common names', async () => {
      const input = await inputOf(node('video', { model: 'owner/video-model', prompt: 'waves' }), {
        'start-frame': imageInput('start.png'),
        'end-frame': imageInput('end.png'),
        reference: [imageInput('ref-a.png'), imageInput('ref-b.png')],
      });

      expect(input).toEqual({
        prompt: 'waves',
        image: 'start.png',
        last_frame: 'end.png',
        reference_images: ['ref-a.png', 'ref-b.png'],
      });
    });

    it('video: the first image on the general input is the start frame, the rest are references', async () => {
      const input = await inputOf(node('video', { model: 'owner/video-model', prompt: 'waves' }), {
        in: [imageInput('first.png'), imageInput('second.png'), imageInput('third.png')],
      });

      expect(input).toEqual({
        prompt: 'waves',
        image: 'first.png',
        reference_images: ['second.png', 'third.png'],
      });
    });

    it('video: with a start frame connected, images on the general input are references', async () => {
      const input = await inputOf(node('video', { model: 'owner/video-model', prompt: 'waves' }), {
        in: imageInput('general.png'),
        'start-frame': imageInput('start.png'),
        reference: imageInput('ref.png'),
      });

      expect(input).toEqual({
        prompt: 'waves',
        image: 'start.png',
        reference_images: ['ref.png', 'general.png'],
      });
    });

    it('video: a connected start frame beats the node’s own image URL', async () => {
      const input = await inputOf(
        node('video', {
          model: 'owner/video-model',
          prompt: 'waves',
          imageUrl: 'https://example.com/own.png',
        }),
        { 'start-frame': imageInput('start.png') }
      );

      expect(input).toEqual({ prompt: 'waves', image: 'start.png' });
    });

    it('video: runs from a start frame alone, without a prompt', async () => {
      const input = await inputOf(node('video', { model: 'owner/video-model', prompt: '' }), {
        'start-frame': imageInput('start.png'),
      });

      expect(input).toEqual({ image: 'start.png' });
    });

    it('video: runs from references alone, without a prompt', async () => {
      const input = await inputOf(node('video', { model: 'owner/video-model', prompt: '' }), {
        reference: imageInput('ref.png'),
      });

      expect(input).toEqual({ reference_images: ['ref.png'] });
    });

    it('image: one reference is sent as image, several as image_input after the connected image', async () => {
      const single = await inputOf(node('image', { model: 'owner/image-model', prompt: 'a cat' }), {
        reference: imageInput('ref.png'),
      });
      const several = await inputOf(
        node('image', { model: 'owner/image-model', prompt: 'a cat' }),
        {
          in: imageInput('general.png'),
          reference: [imageInput('ref-a.png'), imageInput('ref-b.png')],
        }
      );

      expect(single).toEqual({ prompt: 'a cat', image: 'ref.png' });
      expect(several).toEqual({
        prompt: 'a cat',
        image_input: ['general.png', 'ref-a.png', 'ref-b.png'],
      });
    });

    it('upscaler: an image on a role port counts as the image to upscale', async () => {
      const input = await inputOf(node('upscaler', { model: 'owner/upscaler', scale: 2 }), {
        reference: imageInput('ref.png'),
      });

      expect(input).toEqual({ image: 'ref.png', scale: 2 });
    });

    it('audio: rejects reference images; an element gives its description only', async () => {
      await expect(
        prepareNodeRequest(node('audio', { prompt: 'calm piano' }), {
          reference: imageInput('a.png'),
        })
      ).rejects.toThrow('Audio Generation: image and video inputs are not supported.');

      const input = await inputOf(node('audio', { prompt: 'a theme for @Mara' }), {
        in: elementInput('Mara', 'a woman', [{ value: 'mara.png' }]),
      });
      expect(input).toMatchObject({ prompt: 'a theme for Mara (a woman)' });
      expect(JSON.stringify(input)).not.toContain('mara.png');
    });

    it('audio: a picture goes to a music model that takes pictures', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({
          prompt: { type: 'string' },
          images: { type: 'array', items: { type: 'string', format: 'uri' } },
        })
      );

      const input = await inputOf(node('audio', { model: 'owner/music', prompt: 'a folk song' }), {
        in: imageInput('photo.png'),
      });

      expect(input).toEqual({ prompt: 'a folk song', images: ['photo.png'] });
    });

    it('audio: a picture is refused by a model without an image input', async () => {
      mockFetchSchema.mockResolvedValue(makeSchema({ prompt: { type: 'string' } }));

      await expect(
        prepareNodeRequest(node('audio', { model: 'owner/music', prompt: 'a folk song' }), {
          in: imageInput('photo.png'),
        })
      ).rejects.toThrow();
    });

    it('audio: cannot place a connected voice sample without knowing the model’s inputs', async () => {
      await expect(
        prepareNodeRequest(node('audio', { model: 'owner/voice-clone', prompt: 'Hello' }), {
          in: audioInput('voice.wav'),
        })
      ).rejects.toThrow(
        'Audio Generation: could not read the inputs of "owner/voice-clone" to place the connected audio.'
      );
    });
  });

  describe('Replicate, with the model’s schema', () => {
    const videoSchema = makeSchema({
      prompt: { type: 'string' },
      image: { type: 'string', format: 'uri' },
      last_frame: { type: 'string', format: 'uri' },
      reference_images: { type: 'array', items: { type: 'string', format: 'uri' } },
    });

    it('video: places each role image in the model’s own field', async () => {
      mockFetchSchema.mockResolvedValue(videoSchema);

      const input = await inputOf(node('video', { model: 'owner/video-model', prompt: 'waves' }), {
        'start-frame': imageInput('start.png'),
        'end-frame': imageInput('end.png'),
        reference: [imageInput('ref-a.png'), imageInput('ref-b.png')],
      });

      expect(input).toEqual({
        prompt: 'waves',
        image: 'start.png',
        last_frame: 'end.png',
        reference_images: ['ref-a.png', 'ref-b.png'],
      });
    });

    it('video: sends the Replicate form of role images, not the portable one', async () => {
      mockFetchSchema.mockResolvedValue(videoSchema);

      const input = await inputOf(node('video', { model: 'owner/video-model', prompt: 'waves' }), {
        'start-frame': imageInput(
          'https://api.replicate.com/v1/files/a',
          'data:image/png;base64,A'
        ),
      });

      expect(input).toEqual({ prompt: 'waves', image: 'https://api.replicate.com/v1/files/a' });
    });

    it('video: reference images need a model with a reference input', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({ prompt: { type: 'string' }, image: { type: 'string', format: 'uri' } })
      );

      await expect(
        prepareNodeRequest(node('video', { model: 'owner/image-to-video', prompt: 'waves' }), {
          'start-frame': imageInput('start.png'),
          reference: imageInput('ref.png'),
        })
      ).rejects.toThrow(
        'Video: model "owner/image-to-video" has no input for reference images. Disconnect it or pick another model.'
      );
    });

    it('image: reference images need a model with an image input', async () => {
      mockFetchSchema.mockResolvedValue(makeSchema({ prompt: { type: 'string' } }));

      await expect(
        prepareNodeRequest(node('image', { model: 'owner/text-to-image', prompt: 'a cat' }), {
          reference: imageInput('ref.png'),
        })
      ).rejects.toThrow(
        'Image Generation: model "owner/text-to-image" has no input for reference images. Disconnect it or pick another model.'
      );
    });

    // Suspected bug: the references are merged with the image to edit, then dropped, because
    // the main field takes one image; only `image` is sent.
    it('image: keeps references in the reference field and the image to edit in the main one', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({
          prompt: { type: 'string' },
          image: { type: 'string', format: 'uri' },
          style_reference_images: { type: 'array', items: { type: 'string', format: 'uri' } },
        })
      );

      const input = await inputOf(node('image', { model: 'owner/styled', prompt: 'a cat' }), {
        in: imageInput('general.png'),
        reference: [imageInput('ref-a.png'), imageInput('ref-b.png')],
      });

      expect(input).toEqual({
        prompt: 'a cat',
        image: 'general.png',
        style_reference_images: ['ref-a.png', 'ref-b.png'],
      });
    });

    it('audio: sends a connected voice sample to the model’s audio field', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({
          text: { type: 'string' },
          speaker_audio: { type: 'string', format: 'uri' },
          speed: { type: 'number', default: 1 },
        })
      );

      const input = await inputOf(
        node('audio', { model: 'owner/voice-clone', prompt: 'Hello there', duration: 8 }),
        { in: audioInput('https://example.com/voice.wav') }
      );

      expect(input).toEqual({
        text: 'Hello there',
        speaker_audio: 'https://example.com/voice.wav',
        speed: 1,
      });
    });

    it('audio: uses the model schema for its settings', async () => {
      mockFetchSchema.mockResolvedValue(
        makeSchema({
          prompt: { type: 'string' },
          duration: { type: 'integer', minimum: 1, maximum: 30 },
          temperature: { type: 'number' },
        })
      );

      const input = await inputOf(
        node('audio', {
          model: 'owner/music',
          prompt: 'calm piano',
          duration: 45,
          temperature: 0.8,
        }),
        {}
      );

      expect(input).toEqual({ prompt: 'calm piano', duration: 30, temperature: 0.8 });
    });
  });

  describe('fal.ai, model inputs unknown', () => {
    it('video: sends the role images under fal.ai’s common names', async () => {
      const input = await inputOf(node('video', { model: 'fal-ai/some-video', prompt: 'waves' }), {
        'start-frame': imageInput('https://replicate/start', 'data:image/png;base64,START'),
        'end-frame': imageInput('https://example.com/end.png'),
        reference: [imageInput('https://example.com/ref.png')],
      });

      expect(input).toEqual({
        prompt: 'waves',
        image_url: 'data:image/png;base64,START',
        end_image_url: 'https://example.com/end.png',
        reference_image_urls: ['https://example.com/ref.png'],
      });
    });

    it('video: an image on the general input is the start frame', async () => {
      const input = await inputOf(node('video', { model: 'fal-ai/some-video', prompt: 'waves' }), {
        in: [imageInput('https://example.com/a.png'), imageInput('https://example.com/b.png')],
      });

      expect(input).toEqual({
        prompt: 'waves',
        image_url: 'https://example.com/a.png',
        reference_image_urls: ['https://example.com/b.png'],
      });
    });

    it('image: sends the connected image and the references in one list', async () => {
      const input = await inputOf(node('image', { model: 'fal-ai/some-edit', prompt: 'a cat' }), {
        in: imageInput('https://example.com/general.png'),
        reference: [imageInput('https://example.com/ref.png')],
      });

      expect(input).toEqual({
        prompt: 'a cat',
        image_url: 'https://example.com/general.png',
        image_urls: ['https://example.com/general.png', 'https://example.com/ref.png'],
      });
    });

    it('image: references alone fill both image_url and image_urls', async () => {
      const input = await inputOf(node('image', { model: 'fal-ai/some-edit', prompt: 'a cat' }), {
        reference: [
          imageInput('https://example.com/a.png'),
          imageInput('https://example.com/b.png'),
        ],
      });

      expect(input).toEqual({
        prompt: 'a cat',
        image_url: 'https://example.com/a.png',
        image_urls: ['https://example.com/a.png', 'https://example.com/b.png'],
      });
    });
  });

  describe('chat providers', () => {
    it('image: sends references as image parts after the connected images', async () => {
      const prepared = await prepareNodeRequest(
        node('image', {
          prompt: 'combine them',
          model: 'google/gemini-2.5-flash-image',
          provider: 'openrouter',
        }),
        {
          reference: [imageInput('https://replicate/ref', 'data:image/png;base64,REF')],
          in: imageInput('https://example.com/general.png'),
        }
      );

      if (prepared.mode !== 'chat') throw new Error('expected a chat request');
      expect(prepared.chat.messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'combine them' },
            { type: 'image_url', image_url: { url: 'https://example.com/general.png' } },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,REF' } },
          ],
        },
      ]);
    });

    it('image: sends an element’s photos as image parts and writes it into the prompt', async () => {
      const prepared = await prepareNodeRequest(
        node('image', {
          prompt: '@Mara at the beach',
          model: 'google/gemini-2.5-flash-image',
          provider: 'openrouter',
        }),
        {
          reference: elementInput('Mara', 'a woman in a yellow raincoat', [
            { value: 'https://replicate/mara', portableValue: 'data:image/png;base64,MARA' },
          ]),
        }
      );

      if (prepared.mode !== 'chat') throw new Error('expected a chat request');
      expect(prepared.chat.messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Mara (a woman in a yellow raincoat) at the beach' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,MARA' } },
          ],
        },
      ]);
    });

    it('text: an image on a role port is sent like any connected image', async () => {
      const prepared = await prepareNodeRequest(
        node('text', { prompt: 'Describe this', provider: 'openrouter' }),
        { reference: imageInput('https://example.com/a.png') }
      );

      if (prepared.mode !== 'chat') throw new Error('expected a chat request');
      expect(prepared.chat.messages[0].content).toEqual([
        { type: 'text', text: 'Describe this' },
        { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
      ]);
    });

    it('text: an element without photos only changes the prompt', async () => {
      const prepared = await prepareNodeRequest(
        node('text', { prompt: 'Write a scene for @Mara', provider: 'openrouter' }),
        { in: elementInput('Mara', 'a woman in a yellow raincoat') }
      );

      if (prepared.mode !== 'chat') throw new Error('expected a chat request');
      expect(prepared.chat.messages).toEqual([
        { role: 'user', content: 'Write a scene for Mara (a woman in a yellow raincoat)' },
      ]);
    });
  });
});

describe('prepareNodeRequest: blank values', () => {
  // Suspected bug: an empty media node (the Image Edit Chain template before a photo is
  // picked) reaches the model as image_input: [""].
  it('does not send a connected image that has no value', async () => {
    mockFetchSchema.mockResolvedValue(
      makeSchema({
        prompt: { type: 'string' },
        image_input: { type: 'array', items: { type: 'string', format: 'uri' } },
      })
    );

    const prepared = await prepareNodeRequest(
      node('image', { model: 'google/nano-banana', prompt: 'replace the background' }),
      { in: imageInput('') }
    );

    if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
    expect(prepared.input).toEqual({ prompt: 'replace the background' });
  });

  // Suspected bug: with a fal.ai schema, the video node's blank "Image URL" / "Video URL"
  // settings are sent as image_url: "" and video_url: "".
  it('fal.ai: does not send the video node’s blank image and video URL settings', async () => {
    clearFalSchemaCache();
    vi.mocked(invoke).mockResolvedValueOnce({
      components: {
        schemas: {
          VideoInput: {
            properties: {
              prompt: { type: 'string' },
              image_url: { type: 'string' },
              video_url: { type: 'string' },
            },
            required: ['prompt'],
          },
        },
      },
    });

    try {
      const prepared = await prepareNodeRequest(
        node('video', {
          model: 'fal-ai/text-or-image-to-video',
          prompt: 'waves',
          imageUrl: '',
          videoUrl: '',
        }),
        {}
      );

      if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
      expect(prepared.input).toEqual({ prompt: 'waves' });
    } finally {
      clearFalSchemaCache();
    }
  });
});

describe('prepareNodeRequest: elements in prompts', () => {
  const mara = (images: { value: string }[] = []) =>
    elementInput('Mara', 'a woman in a yellow raincoat', images);
  const promptOf = async (target: GenerationNode, inputs: NodeInputs): Promise<unknown> => {
    const prepared = await prepareNodeRequest(target, inputs);
    if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
    return prepared.input.prompt;
  };

  it('replaces @Name in the node’s own prompt', async () => {
    expect(
      await promptOf(
        node('image', { model: 'owner/image-model', prompt: '@Mara waits for a bus' }),
        {
          reference: mara(),
        }
      )
    ).toBe('Mara (a woman in a yellow raincoat) waits for a bus');
  });

  it('replaces @Name in connected text, which stays the prompt', async () => {
    expect(
      await promptOf(node('image', { model: 'owner/image-model', prompt: 'own prompt' }), {
        in: textInput('@Mara rides a night bus'),
        reference: mara(),
      })
    ).toBe('Mara (a woman in a yellow raincoat) rides a night bus');
  });

  it('describes an element the prompt does not mention after the prompt', async () => {
    expect(
      await promptOf(node('image', { model: 'owner/image-model', prompt: 'a rainy street' }), {
        reference: mara(),
      })
    ).toBe('a rainy street\n\nMara: a woman in a yellow raincoat');
  });

  it('fills chip placeholders before elements are worked in', async () => {
    expect(
      await promptOf(
        node('image', { model: 'owner/image-model', prompt: '__WHO__ at __PLACE__' }),
        {
          in: [chipInput('WHO', '@Mara'), chipInput('PLACE', 'the harbour')],
          reference: mara(),
        }
      )
    ).toBe('Mara (a woman in a yellow raincoat) at the harbour');
  });

  it('does not work elements into the negative prompt', async () => {
    const prepared = await prepareNodeRequest(
      node('image', {
        model: 'fal-ai/flux/dev',
        prompt: '@Mara waits',
        negativePrompt: '@Mara blurry',
      }),
      { reference: mara() }
    );

    if (prepared.mode !== 'prediction') throw new Error('expected a prediction');
    expect(prepared.input).toMatchObject({
      prompt: 'Mara (a woman in a yellow raincoat) waits',
      negative_prompt: '@Mara blurry',
    });
  });

  it('lets an element’s description stand in for a missing prompt', async () => {
    expect(
      await promptOf(node('image', { model: 'owner/image-model', prompt: '' }), {
        reference: mara(),
      })
    ).toBe('Mara: a woman in a yellow raincoat');
  });

  it('video: an element’s photos go to the model’s reference input, when it has one', async () => {
    const element = { reference: mara([{ value: 'mara-1.png' }, { value: 'mara-2.png' }]) };
    const video = node('video', { model: 'owner/video-model', prompt: '@Mara runs' });
    const uri = { type: 'string', format: 'uri' };

    // The model's inputs are not known: only the description is sent.
    const unknown = await prepareNodeRequest(video, element);
    if (unknown.mode !== 'prediction') throw new Error('expected a prediction');
    expect(unknown.input).toEqual({ prompt: 'Mara (a woman in a yellow raincoat) runs' });

    mockFetchSchema.mockResolvedValue(
      makeSchema({
        prompt: { type: 'string' },
        image: uri,
        reference_images: { type: 'array', items: uri },
      })
    );
    const withReferences = await prepareNodeRequest(video, element);
    if (withReferences.mode !== 'prediction') throw new Error('expected a prediction');
    expect(withReferences.input).toEqual({
      prompt: 'Mara (a woman in a yellow raincoat) runs',
      reference_images: ['mara-1.png', 'mara-2.png'],
    });

    // The only image input is the first frame: the photos are left out, not sent as a frame.
    mockFetchSchema.mockResolvedValue(makeSchema({ prompt: { type: 'string' }, image: uri }));
    const framesOnly = await prepareNodeRequest(video, element);
    if (framesOnly.mode !== 'prediction') throw new Error('expected a prediction');
    expect(framesOnly.input).toEqual({ prompt: 'Mara (a woman in a yellow raincoat) runs' });
  });

  it('gives the same request for the same element, so an unchanged node can be reused', async () => {
    const build = () =>
      prepareNodeRequest(node('image', { model: 'owner/image-model', prompt: '@Mara waits' }), {
        reference: mara([{ value: 'mara.png' }]),
      });

    expect(await build()).toEqual(await build());
  });
});
