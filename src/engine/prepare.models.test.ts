/**
 * Requests for real models.
 *
 * The input schemas below use the field names the providers publish for each
 * model. Each test wires a node the way the pipeline templates do (start
 * frame, end frame, references, element, connected speech, prompt or text) and
 * checks that every value lands in the field the model reads it from, and that
 * nothing else is sent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useSettingsStore } from '../stores/useSettingsStore';
import { clearFalSchemaCache } from '../utils/falSchema';
import { fetchModelSchema, normalizeSchema } from '../utils/replicateSchemaCache';
import {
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
// `invoke` is mocked globally in src/test-setup.js; fal.ai schemas are read through it.
const mockInvoke = vi.mocked(invoke);

// =============================================================================
// Model schemas
// =============================================================================

type Properties = Record<string, Record<string, unknown>>;

const text = { type: 'string' };
const uri = { type: 'string', format: 'uri' };
const uriList = { type: 'array', items: { type: 'string', format: 'uri' } };
const choice = (options: string[]) => ({ type: 'string', enum: options });
const wholeChoice = (options: number[]) => ({ type: 'integer', enum: options });

/** Replicate: inputs live at `components.schemas.Input`. */
const REPLICATE_MODELS: Record<string, { properties: Properties; required: string[] }> = {
  'google/nano-banana': {
    properties: {
      prompt: text,
      image_input: uriList,
      aspect_ratio: choice(['match_input_image', '1:1', '16:9', '9:16', '4:3', '3:4']),
      output_format: choice(['jpg', 'png']),
    },
    required: ['prompt'],
  },
  'black-forest-labs/flux-2-klein-4b': {
    properties: {
      prompt: text,
      images: uriList,
      aspect_ratio: choice(['1:1', '16:9', '9:16', '4:3', '3:4', 'match_input_image']),
      seed: { type: 'integer' },
    },
    required: ['prompt'],
  },
  'black-forest-labs/flux-kontext-pro': {
    properties: { prompt: text, input_image: uri },
    required: ['prompt'],
  },
  'google/veo-3.1': {
    properties: {
      prompt: text,
      image: uri,
      last_frame: uri,
      reference_images: uriList,
      duration: wholeChoice([4, 6, 8]),
      aspect_ratio: choice(['16:9', '9:16']),
      resolution: choice(['720p', '1080p']),
    },
    required: ['prompt'],
  },
  'google/veo-3.1-fast': {
    properties: {
      prompt: text,
      image: uri,
      last_frame: uri,
      duration: wholeChoice([4, 6, 8]),
      aspect_ratio: choice(['16:9', '9:16']),
      resolution: choice(['720p', '1080p']),
    },
    required: ['prompt'],
  },
  'bytedance/seedance-1-lite': {
    properties: {
      prompt: text,
      image: uri,
      last_frame_image: uri,
      reference_images: uriList,
      duration: { type: 'integer', minimum: 4, maximum: 12 },
    },
    required: ['prompt'],
  },
  'kwaivgi/kling-v2.5-turbo-pro': {
    properties: {
      prompt: text,
      start_image: uri,
      end_image: uri,
      image: { ...uri, description: 'Deprecated: use start_image instead.' },
      duration: wholeChoice([5, 10]),
    },
    required: ['prompt'],
  },
  'lightricks/ltx-2-fast': {
    properties: {
      prompt: text,
      image: uri,
      duration: wholeChoice([6, 8, 10, 12, 14, 16, 18, 20]),
      resolution: choice(['1080p', '1440p', '2160p']),
    },
    required: ['prompt'],
  },
  'wan-video/wan-2.7-i2v': {
    properties: { prompt: text, first_frame: uri, last_frame: uri },
    required: [],
  },
  'minimax/speech-02-turbo': {
    properties: {
      text,
      voice_id: { type: 'string', default: 'English_Wiselady' },
      speed: { type: 'number' },
      emotion: choice(['auto', 'happy', 'sad', 'angry', 'neutral']),
    },
    required: ['text'],
  },
  'resemble-ai/chatterbox': {
    properties: { prompt: text, audio_prompt: uri },
    required: ['prompt'],
  },
  'bytedance/omni-human-1.5': {
    properties: { image: uri, audio: uri, prompt: text },
    required: ['image', 'audio'],
  },
  'sync/lipsync-2': {
    properties: { video: uri, audio: uri, sync_mode: choice(['loop', 'bounce', 'cut_off']) },
    required: ['video', 'audio'],
  },
  'google/lyria-2': {
    properties: { prompt: text, negative_prompt: text, seed: { type: 'integer' } },
    required: ['prompt'],
  },
};

/** fal.ai: file inputs are plain strings named `..._url` / `..._urls`. */
const FAL_MODELS: Record<
  string,
  { properties: Properties; required: string[]; shared?: Record<string, unknown> }
> = {
  'fal-ai/nano-banana/edit': {
    properties: { prompt: text, image_urls: { type: 'array', items: text } },
    required: ['prompt', 'image_urls'],
  },
  'fal-ai/kling-video/v2.1/pro/image-to-video': {
    properties: {
      prompt: text,
      image_url: text,
      tail_image_url: text,
      duration: choice(['5', '10']),
    },
    required: ['prompt', 'image_url'],
  },
  'fal-ai/veo3.1/first-last-frame-to-video': {
    properties: {
      prompt: text,
      first_frame_url: text,
      last_frame_url: text,
      duration: choice(['4s', '6s', '8s']),
    },
    required: ['prompt', 'first_frame_url', 'last_frame_url'],
  },
  'fal-ai/bytedance/seedance/v1/lite/reference-to-video': {
    properties: { prompt: text, reference_image_urls: { type: 'array', items: text } },
    required: ['prompt', 'reference_image_urls'],
  },
  'fal-ai/minimax/speech-02-hd': {
    properties: {
      text,
      voice_setting: { $ref: '#/components/schemas/VoiceSetting' },
      output_format: { type: 'string', enum: ['url', 'hex'], default: 'hex' },
    },
    required: ['text'],
    shared: {
      VoiceSetting: {
        type: 'object',
        properties: { voice_id: { type: 'string' }, speed: { type: 'number' } },
      },
    },
  },
  'fal-ai/sync-lipsync/v2': {
    properties: { video_url: text, audio_url: text },
    required: ['video_url', 'audio_url'],
  },
  'fal-ai/bytedance/omnihuman': {
    properties: { image_url: text, audio_url: text },
    required: ['image_url', 'audio_url'],
  },
};

const replicateDocument = (model: string) => ({
  components: {
    schemas: {
      Input: { type: 'object', ...REPLICATE_MODELS[model] },
      Output: { type: 'string', format: 'uri' },
    },
  },
});

const falDocument = (endpoint: string) => {
  const { properties, required, shared = {} } = FAL_MODELS[endpoint];
  return {
    paths: {
      [`/${endpoint}`]: {
        post: {
          requestBody: {
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/ModelInput' } },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        ModelInput: { type: 'object', properties, required },
        ModelOutput: { type: 'object', properties: {} },
        ...shared,
      },
    },
  };
};

// =============================================================================
// Nodes and connections
// =============================================================================

// Node data as the app creates it: the node's own settings with their defaults,
// plus bookkeeping that must never reach a model.
const BOOKKEEPING = {
  title: 'A node',
  executionOrder: 3,
  destinationFolder: '',
  output: 'https://replicate.delivery/earlier.png',
  outputs: ['https://replicate.delivery/earlier.png'],
  outputKey: 'abc-123',
  lastRunAt: 1700000000000,
  metadata: 'Earlier run',
  status: 'idle',
  error: null,
};

const imageNode = (model: string, data: GenerationNodeData = {}): GenerationNode => ({
  id: 'image-1',
  type: 'image',
  data: {
    ...BOOKKEEPING,
    model,
    prompt: '',
    negativePrompt: '',
    width: 1024,
    height: 1024,
    numOutputs: 1,
    ...data,
  },
});

const videoNode = (model: string, data: GenerationNodeData = {}): GenerationNode => ({
  id: 'video-1',
  type: 'video',
  data: {
    ...BOOKKEEPING,
    model,
    prompt: '',
    imageUrl: '',
    videoUrl: '',
    duration: 5,
    fps: 24,
    ...data,
  },
});

const audioNode = (model: string, data: GenerationNodeData = {}): GenerationNode => ({
  id: 'audio-1',
  type: 'audio',
  data: { ...BOOKKEEPING, model, prompt: '', duration: 8, temperature: 1, ...data },
});

const textInput = (value: string) => ({ type: 'text', value });
const imageInput = (value: string, portableValue?: string) => ({
  type: 'image',
  value,
  ...(portableValue ? { portableValue } : {}),
});
const videoInput = (value: string, portableValue?: string) => ({
  type: 'video',
  value,
  ...(portableValue ? { portableValue } : {}),
});
const audioInput = (value: string, portableValue?: string) => ({
  type: 'audio',
  value,
  ...(portableValue ? { portableValue } : {}),
});
const elementInput = (
  name: string,
  description: string,
  images: { value: string; portableValue?: string }[] = []
) => ({ type: 'element', value: description || name, name, description, images });

const START = 'https://replicate.delivery/start.png';
const END = 'https://replicate.delivery/end.png';
const REF_A = 'https://replicate.delivery/ref-a.png';
const REF_B = 'https://replicate.delivery/ref-b.png';
const PHOTO = 'https://api.replicate.com/v1/files/photo';
const SPEECH = 'https://replicate.delivery/speech.mp3';
const CLIP = 'https://replicate.delivery/clip.mp4';

/** The input of the prediction a node would send. */
const inputFor = async (
  node: GenerationNode,
  inputs: NodeInputs
): Promise<Record<string, unknown>> => {
  const prepared = await prepareNodeRequest(node, inputs);
  if (prepared.mode !== 'prediction') throw new Error('expected a prediction request');
  expect(prepared.model).toBe(node.data.model);
  return prepared.input;
};

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  useSettingsStore.setState({
    replicateApiKey: 'r8_test',
    falApiKey: 'fal_test',
    openRouterApiKey: '',
    openaiApiKey: '',
    anthropicApiKey: '',
    geminiApiKey: '',
  });
  clearFalSchemaCache();
  mockFetchSchema.mockReset();
  mockFetchSchema.mockImplementation(async (model: string) => {
    if (!REPLICATE_MODELS[model]) throw new Error(`No schema fixture for ${model}`);
    return normalizeSchema(replicateDocument(model), model);
  });
  mockInvoke.mockReset();
  mockInvoke.mockImplementation(async (command, args) => {
    const endpoint = (args as { model?: string } | undefined)?.model ?? '';
    if (command !== 'fal_model_schema' || !FAL_MODELS[endpoint]) {
      throw new Error(`Unexpected command: ${command} ${endpoint}`);
    }
    return falDocument(endpoint);
  });
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

// =============================================================================
// Replicate: image models
// =============================================================================

describe('Replicate image models', () => {
  describe('google/nano-banana', () => {
    const model = 'google/nano-banana';

    it('sends only the prompt and aspect ratio for a plain text-to-image run', async () => {
      const input = await inputFor(
        imageNode(model, { prompt: 'a lighthouse at dusk', aspect_ratio: '16:9' }),
        {}
      );

      expect(input).toEqual({ prompt: 'a lighthouse at dusk', aspect_ratio: '16:9' });
    });

    it('sends the photo to edit as image_input', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'replace the background' }), {
        in: imageInput(PHOTO, 'data:image/png;base64,PHOTO'),
      });

      expect(input).toEqual({ prompt: 'replace the background', image_input: [PHOTO] });
    });

    it('sends an element’s photos as image_input and writes the element into the prompt', async () => {
      const input = await inputFor(
        imageNode(model, {
          prompt: 'Studio hero shot of @Product standing on wet slate',
          aspect_ratio: '16:9',
        }),
        {
          reference: elementInput('Product', 'a matte black water bottle', [
            { value: REF_A },
            { value: REF_B },
          ]),
        }
      );

      expect(input).toEqual({
        prompt: 'Studio hero shot of Product (a matte black water bottle) standing on wet slate',
        image_input: [REF_A, REF_B],
        aspect_ratio: '16:9',
      });
    });

    it('sends no image field for an element without photos', async () => {
      const input = await inputFor(imageNode(model, { prompt: '@Product on a table' }), {
        reference: elementInput('Product', 'a matte black water bottle'),
      });

      expect(input).toEqual({ prompt: 'Product (a matte black water bottle) on a table' });
    });

    it('sends images on the reference port as image_input', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'same style, new scene' }), {
        reference: [imageInput(REF_A), imageInput(REF_B)],
      });

      expect(input).toEqual({ prompt: 'same style, new scene', image_input: [REF_A, REF_B] });
    });

    it('sends the image to edit first and the references after it, in one list', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'put @Mara in this room' }), {
        in: imageInput(PHOTO),
        reference: elementInput('Mara', 'a woman in a yellow raincoat', [{ value: REF_A }]),
      });

      expect(input).toEqual({
        prompt: 'put Mara (a woman in a yellow raincoat) in this room',
        image_input: [PHOTO, REF_A],
      });
    });

    it('uses one scene of a list as the prompt (connected text beats the blank own prompt)', async () => {
      const input = await inputFor(imageNode(model, { aspect_ratio: '16:9' }), {
        in: textInput('@Mara waits at a rainy bus stop. Cinematic film still, 35mm'),
        reference: elementInput('Mara', 'a woman in a yellow raincoat', [{ value: REF_A }]),
      });

      expect(input).toEqual({
        prompt:
          'Mara (a woman in a yellow raincoat) waits at a rainy bus stop. Cinematic film still, 35mm',
        image_input: [REF_A],
        aspect_ratio: '16:9',
      });
    });

    it('drops an aspect ratio the model does not offer', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'a cat', aspect_ratio: '21:9' }), {});

      expect(input).toEqual({ prompt: 'a cat' });
    });
  });

  describe('black-forest-labs/flux-2-klein-4b', () => {
    const model = 'black-forest-labs/flux-2-klein-4b';

    it('sends the prompt, aspect ratio and seed', async () => {
      const input = await inputFor(
        imageNode(model, { prompt: 'a portrait', aspect_ratio: '3:4', seed: 7 }),
        {}
      );

      expect(input).toEqual({ prompt: 'a portrait', aspect_ratio: '3:4', seed: 7 });
    });

    it('sends connected images and references together as images', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'blend them' }), {
        in: imageInput(PHOTO),
        reference: [imageInput(REF_A), imageInput(REF_B)],
      });

      expect(input).toEqual({ prompt: 'blend them', images: [PHOTO, REF_A, REF_B] });
    });

    it('sends references alone as images', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'in this style' }), {
        reference: imageInput(REF_A),
      });

      expect(input).toEqual({ prompt: 'in this style', images: [REF_A] });
    });
  });

  describe('black-forest-labs/flux-kontext-pro', () => {
    const model = 'black-forest-labs/flux-kontext-pro';

    it('sends the image to edit as the single input_image', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'make it night' }), {
        in: imageInput(PHOTO),
      });

      expect(input).toEqual({ prompt: 'make it night', input_image: PHOTO });
    });

    it('sends one reference as input_image, the model’s only image input', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'make it night' }), {
        reference: imageInput(REF_A),
      });

      expect(input).toEqual({ prompt: 'make it night', input_image: REF_A });
    });

    // Suspected bug: only the first reference is sent; the second is dropped without a word,
    // while two images on the general input are refused (next test).
    it('rejects two references for the single image input', async () => {
      await expect(
        inputFor(imageNode(model, { prompt: 'make it night' }), {
          reference: [imageInput(REF_A), imageInput(REF_B)],
        })
      ).rejects.toThrow(
        'Image Generation: model "black-forest-labs/flux-kontext-pro" accepts a single image input, but 2 are connected.'
      );
    });

    it('rejects two connected images for the single image input', async () => {
      await expect(
        inputFor(imageNode(model, { prompt: 'make it night' }), {
          in: [imageInput(PHOTO), imageInput(REF_A)],
        })
      ).rejects.toThrow(
        'Image Generation: model "black-forest-labs/flux-kontext-pro" accepts a single image input, but 2 are connected.'
      );
    });
  });
});

// =============================================================================
// Replicate: video models
// =============================================================================

describe('Replicate video models', () => {
  describe('google/veo-3.1', () => {
    const model = 'google/veo-3.1';

    it('places the start frame, end frame and references in their own fields', async () => {
      const input = await inputFor(
        videoNode(model, { prompt: 'slow push-in', aspect_ratio: '16:9', duration: 8 }),
        {
          'start-frame': imageInput(START),
          'end-frame': imageInput(END),
          reference: [imageInput(REF_A), imageInput(REF_B)],
        }
      );

      expect(input).toEqual({
        prompt: 'slow push-in',
        image: START,
        last_frame: END,
        reference_images: [REF_A, REF_B],
        duration: 8,
        aspect_ratio: '16:9',
      });
    });

    it('fits the node’s default 5 seconds to a length the model offers', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'waves' }), {});

      expect(input).toEqual({ prompt: 'waves', duration: 4 });
    });

    it('treats an image on the general input as the start frame and further ones as references', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'waves', duration: 6 }), {
        in: [imageInput(START), imageInput(REF_A), imageInput(REF_B)],
      });

      expect(input).toEqual({
        prompt: 'waves',
        image: START,
        reference_images: [REF_A, REF_B],
        duration: 6,
      });
    });

    it('keeps an image on the general input as a reference when a start frame is connected', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'waves', duration: 6 }), {
        in: imageInput(REF_A),
        'start-frame': imageInput(START),
      });

      expect(input).toEqual({
        prompt: 'waves',
        image: START,
        reference_images: [REF_A],
        duration: 6,
      });
    });

    it('sends an element’s photos as reference_images', async () => {
      const input = await inputFor(videoNode(model, { prompt: '@Mara runs', duration: 4 }), {
        reference: elementInput('Mara', 'a woman in a yellow raincoat', [{ value: REF_A }]),
      });

      expect(input).toEqual({
        prompt: 'Mara (a woman in a yellow raincoat) runs',
        reference_images: [REF_A],
        duration: 4,
      });
    });

    it('drops a resolution the model does not offer and keeps one it does', async () => {
      const dropped = await inputFor(
        videoNode(model, { prompt: 'waves', duration: 4, resolution: '2160p' }),
        {}
      );
      const kept = await inputFor(
        videoNode(model, { prompt: 'waves', duration: 4, resolution: '1080p' }),
        {}
      );

      expect(dropped).toEqual({ prompt: 'waves', duration: 4 });
      expect(kept).toEqual({ prompt: 'waves', duration: 4, resolution: '1080p' });
    });
  });

  describe('google/veo-3.1-fast', () => {
    const model = 'google/veo-3.1-fast';

    it('animates a frame: the frame is image, the scene is the prompt', async () => {
      const input = await inputFor(videoNode(model, { aspect_ratio: '16:9' }), {
        in: textInput('A baker opens the shop at dawn. Cinematic film still'),
        'start-frame': imageInput(START),
      });

      expect(input).toEqual({
        prompt: 'A baker opens the shop at dawn. Cinematic film still',
        image: START,
        duration: 4,
        aspect_ratio: '16:9',
      });
    });

    it('places the start and end frame', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'morph', duration: 8 }), {
        'start-frame': imageInput(START),
        'end-frame': imageInput(END),
      });

      expect(input).toEqual({ prompt: 'morph', image: START, last_frame: END, duration: 8 });
    });

    it('refuses reference images when a start frame is connected', async () => {
      await expect(
        inputFor(videoNode(model, { prompt: 'waves' }), {
          'start-frame': imageInput(START),
          reference: imageInput(REF_A),
        })
      ).rejects.toThrow(
        'Video: model "google/veo-3.1-fast" has no input for reference images. Disconnect it or pick another model.'
      );
    });

    // Suspected bug: with no start frame connected, the reference is sent as `image`,
    // so the clip opens on the reference picture instead of the run being refused.
    it('refuses reference images when nothing else is connected', async () => {
      await expect(
        inputFor(videoNode(model, { prompt: 'waves' }), { reference: imageInput(REF_A) })
      ).rejects.toThrow(
        'Video: model "google/veo-3.1-fast" has no input for reference images. Disconnect it or pick another model.'
      );
    });
  });

  describe('bytedance/seedance-1-lite', () => {
    const model = 'bytedance/seedance-1-lite';

    it('places the start frame, end frame and references in their own fields', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'a dance' }), {
        'start-frame': imageInput(START),
        'end-frame': imageInput(END),
        reference: imageInput(REF_A),
      });

      expect(input).toEqual({
        prompt: 'a dance',
        image: START,
        last_frame_image: END,
        reference_images: [REF_A],
        duration: 5,
      });
    });

    it.each([
      [5, 5],
      [2, 4],
      [15, 12],
      [7.6, 8],
    ])('fits a duration of %s seconds into the model’s range as %s', async (duration, sent) => {
      const input = await inputFor(videoNode(model, { prompt: 'a dance', duration }), {});

      expect(input).toEqual({ prompt: 'a dance', duration: sent });
    });
  });

  describe('kwaivgi/kling-v2.5-turbo-pro', () => {
    const model = 'kwaivgi/kling-v2.5-turbo-pro';

    it('uses start_image and end_image, not the deprecated image field', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'a chase' }), {
        'start-frame': imageInput(START),
        'end-frame': imageInput(END),
      });

      expect(input).toEqual({
        prompt: 'a chase',
        start_image: START,
        end_image: END,
        duration: 5,
      });
    });

    it('sends an image on the general input as start_image', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'a chase', duration: 10 }), {
        in: imageInput(START),
      });

      expect(input).toEqual({ prompt: 'a chase', start_image: START, duration: 10 });
    });

    it.each([
      [5, 5],
      [10, 10],
      [7, 5],
      [8, 10],
      [30, 10],
    ])(
      'fits a duration of %s seconds to the nearest offered length, %s',
      async (duration, sent) => {
        const input = await inputFor(videoNode(model, { prompt: 'a chase', duration }), {});

        expect(input).toEqual({ prompt: 'a chase', duration: sent });
      }
    );

    // Suspected bug: the reference is sent in the deprecated `image` field (an alias of
    // start_image) next to the real start frame.
    it('refuses reference images instead of sending them as a frame', async () => {
      await expect(
        inputFor(videoNode(model, { prompt: 'a chase' }), {
          'start-frame': imageInput(START),
          'end-frame': imageInput(END),
          reference: imageInput(REF_A),
        })
      ).rejects.toThrow(
        'Video: model "kwaivgi/kling-v2.5-turbo-pro" has no input for reference images. Disconnect it or pick another model.'
      );
    });
  });

  describe('lightricks/ltx-2-fast', () => {
    const model = 'lightricks/ltx-2-fast';

    it('sends the start frame as image and fits 5 seconds to the shortest length', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'drifting fog' }), {
        'start-frame': imageInput(START),
      });

      expect(input).toEqual({ prompt: 'drifting fog', image: START, duration: 6 });
    });

    it('refuses an end frame with a readable error', async () => {
      await expect(
        inputFor(videoNode(model, { prompt: 'drifting fog' }), {
          'start-frame': imageInput(START),
          'end-frame': imageInput(END),
        })
      ).rejects.toThrow(
        'Video: model "lightricks/ltx-2-fast" has no input for an end frame. Disconnect it or pick another model.'
      );
    });

    it.each([
      [6, 6],
      [9, 8],
      [13, 12],
      [60, 20],
    ])('fits a duration of %s seconds to an offered length, %s', async (duration, sent) => {
      const input = await inputFor(videoNode(model, { prompt: 'fog', duration }), {});

      expect(input).toEqual({ prompt: 'fog', duration: sent });
    });

    it('drops a resolution left over from another model', async () => {
      const input = await inputFor(
        videoNode(model, { prompt: 'fog', duration: 6, resolution: '720p' }),
        {}
      );

      expect(input).toEqual({ prompt: 'fog', duration: 6 });
    });
  });

  describe('wan-video/wan-2.7-i2v', () => {
    const model = 'wan-video/wan-2.7-i2v';

    it('sends the start frame as first_frame and the end frame as last_frame', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'a turn' }), {
        'start-frame': imageInput(START),
        'end-frame': imageInput(END),
      });

      expect(input).toEqual({ prompt: 'a turn', first_frame: START, last_frame: END });
    });

    it('sends an image on the general input as first_frame', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'a turn' }), {
        in: imageInput(START),
      });

      expect(input).toEqual({ prompt: 'a turn', first_frame: START });
    });

    it('sends an end frame alone as last_frame', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'a turn' }), {
        'end-frame': imageInput(END),
      });

      expect(input).toEqual({ prompt: 'a turn', last_frame: END });
    });
  });

  describe('bytedance/omni-human-1.5', () => {
    const model = 'bytedance/omni-human-1.5';

    it('talking head: the portrait is image, the speech is audio, a blank prompt is left out', async () => {
      const input = await inputFor(videoNode(model), {
        'start-frame': imageInput(START),
        'audio-in': audioInput(SPEECH),
      });

      expect(input).toEqual({ image: START, audio: SPEECH });
    });

    it('sends a prompt when there is one', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'nodding gently' }), {
        'start-frame': imageInput(START),
        'audio-in': audioInput(SPEECH),
      });

      expect(input).toEqual({ image: START, audio: SPEECH, prompt: 'nodding gently' });
    });
  });

  describe('sync/lipsync-2', () => {
    it('sends the clip as video and the speech as audio', async () => {
      const input = await inputFor(videoNode('sync/lipsync-2'), {
        in: videoInput(CLIP),
        'audio-in': audioInput(SPEECH),
      });

      expect(input).toEqual({ video: CLIP, audio: SPEECH });
    });

    it('refuses an image, which the model has no input for', async () => {
      await expect(
        inputFor(videoNode('sync/lipsync-2'), {
          in: videoInput(CLIP),
          'audio-in': audioInput(SPEECH),
          'start-frame': imageInput(START),
        })
      ).rejects.toThrow(
        'Video: model "sync/lipsync-2" has no input for a start frame. Disconnect it or pick another model.'
      );
    });
  });
});

// =============================================================================
// Replicate: audio models
// =============================================================================

describe('Replicate audio models', () => {
  describe('minimax/speech-02-turbo', () => {
    const model = 'minimax/speech-02-turbo';

    it('speaks the connected script: it goes to text, with the model’s default voice', async () => {
      const input = await inputFor(audioNode(model), {
        in: textInput('A short walk after lunch helps you focus.'),
      });

      expect(input).toEqual({
        text: 'A short walk after lunch helps you focus.',
        voice_id: 'English_Wiselady',
      });
    });

    it('speaks the node’s own line when nothing is connected', async () => {
      const input = await inputFor(
        audioNode(model, { prompt: 'Built for the long way round.' }),
        {}
      );

      expect(input).toEqual({
        text: 'Built for the long way round.',
        voice_id: 'English_Wiselady',
      });
    });

    it('sends voice settings stored on the node', async () => {
      const input = await inputFor(
        audioNode(model, {
          prompt: 'Hello',
          voice_id: 'Deep_Voice_Man',
          speed: 1.2,
          emotion: 'happy',
        }),
        {}
      );

      expect(input).toEqual({
        text: 'Hello',
        voice_id: 'Deep_Voice_Man',
        speed: 1.2,
        emotion: 'happy',
      });
    });

    it('refuses a connected voice sample, which the model has no input for', async () => {
      await expect(
        inputFor(audioNode(model, { prompt: 'Hello' }), { in: audioInput(SPEECH) })
      ).rejects.toThrow(
        'Audio Generation: model "minimax/speech-02-turbo" does not accept audio inputs.'
      );
    });
  });

  describe('resemble-ai/chatterbox', () => {
    const model = 'resemble-ai/chatterbox';

    it('sends the line as prompt and a connected voice sample as audio_prompt', async () => {
      const input = await inputFor(audioNode(model, { prompt: 'Hello there' }), {
        in: audioInput(SPEECH),
      });

      expect(input).toEqual({ prompt: 'Hello there', audio_prompt: SPEECH });
    });

    it('sends only the prompt without a voice sample', async () => {
      const input = await inputFor(audioNode(model), { in: textInput('Hello there') });

      expect(input).toEqual({ prompt: 'Hello there' });
    });
  });

  describe('google/lyria-2', () => {
    const model = 'google/lyria-2';

    it('sends the prompt, negative prompt and seed', async () => {
      const input = await inputFor(
        audioNode(model, {
          prompt: 'Gentle acoustic morning theme',
          negativePrompt: 'drums',
          seed: 11,
        }),
        {}
      );

      expect(input).toEqual({
        prompt: 'Gentle acoustic morning theme',
        negative_prompt: 'drums',
        seed: 11,
      });
    });

    it('sends only the prompt by default', async () => {
      const input = await inputFor(audioNode(model, { prompt: 'Warm pads, 100 bpm' }), {});

      expect(input).toEqual({ prompt: 'Warm pads, 100 bpm' });
    });
  });
});

// =============================================================================
// fal.ai
// =============================================================================

describe('fal.ai models', () => {
  it('reads each endpoint’s schema through the desktop side', async () => {
    await inputFor(imageNode('fal-ai/nano-banana/edit', { prompt: 'edit' }), {
      in: imageInput(PHOTO),
    });

    expect(mockInvoke).toHaveBeenCalledWith('fal_model_schema', {
      model: 'fal-ai/nano-banana/edit',
    });
    expect(mockFetchSchema).not.toHaveBeenCalled();
  });

  describe('fal-ai/nano-banana/edit', () => {
    const model = 'fal-ai/nano-banana/edit';

    it('sends the image to edit in image_urls, in a form fal.ai can fetch', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'replace the background' }), {
        in: imageInput(PHOTO, 'data:image/png;base64,PHOTO'),
      });

      expect(input).toEqual({
        prompt: 'replace the background',
        image_urls: ['data:image/png;base64,PHOTO'],
      });
    });

    it('sends an element’s photos in image_urls', async () => {
      const input = await inputFor(imageNode(model, { prompt: '@Product on wet slate' }), {
        reference: elementInput('Product', 'a black bottle', [
          { value: PHOTO, portableValue: 'data:image/png;base64,ONE' },
          { value: REF_B },
        ]),
      });

      expect(input).toEqual({
        prompt: 'Product (a black bottle) on wet slate',
        image_urls: ['data:image/png;base64,ONE', REF_B],
      });
    });

    it('sends the image to edit and the references together', async () => {
      const input = await inputFor(imageNode(model, { prompt: 'combine' }), {
        in: imageInput(START),
        reference: imageInput(REF_A),
      });

      expect(input).toEqual({ prompt: 'combine', image_urls: [START, REF_A] });
    });
  });

  describe('fal-ai/kling-video/v2.1/pro/image-to-video', () => {
    const model = 'fal-ai/kling-video/v2.1/pro/image-to-video';

    it('sends the start frame as image_url, the end frame as tail_image_url and 5 seconds as "5"', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'a chase' }), {
        'start-frame': imageInput(PHOTO, 'data:image/png;base64,START'),
        'end-frame': imageInput(END),
      });

      expect(input).toEqual({
        prompt: 'a chase',
        image_url: 'data:image/png;base64,START',
        tail_image_url: END,
        duration: '5',
      });
    });

    it.each([
      [10, '10'],
      [7, '5'],
      [8, '10'],
    ])('sends a duration of %s seconds as the text choice %j', async (duration, sent) => {
      const input = await inputFor(videoNode(model, { prompt: 'a chase', duration }), {
        'start-frame': imageInput(START),
      });

      expect(input).toEqual({ prompt: 'a chase', image_url: START, duration: sent });
    });

    it('uses the node’s image URL as the start frame when nothing is connected', async () => {
      const input = await inputFor(
        videoNode(model, { prompt: 'a chase', imageUrl: 'https://example.com/still.png' }),
        {}
      );

      expect(input).toEqual({
        prompt: 'a chase',
        image_url: 'https://example.com/still.png',
        duration: '5',
      });
    });

    it('refuses reference images, which the model has no input for', async () => {
      await expect(
        inputFor(videoNode(model, { prompt: 'a chase' }), {
          'start-frame': imageInput(START),
          'end-frame': imageInput(END),
          reference: imageInput(REF_A),
        })
      ).rejects.toThrow(
        `Video: model "${model}" has no input for reference images. Disconnect it or pick another model.`
      );
    });
  });

  describe('fal-ai/veo3.1/first-last-frame-to-video', () => {
    const model = 'fal-ai/veo3.1/first-last-frame-to-video';

    it('sends the frames as first_frame_url and last_frame_url and 8 seconds as "8s"', async () => {
      const input = await inputFor(videoNode(model, { prompt: 'a morph', duration: 8 }), {
        'start-frame': imageInput(START),
        'end-frame': imageInput(END),
      });

      expect(input).toEqual({
        prompt: 'a morph',
        first_frame_url: START,
        last_frame_url: END,
        duration: '8s',
      });
    });

    it.each([
      [4, '4s'],
      [6, '6s'],
      [5, '4s'],
      [7, '6s'],
      [20, '8s'],
    ])('sends a duration of %s seconds as %j', async (duration, sent) => {
      const input = await inputFor(videoNode(model, { prompt: 'a morph', duration }), {
        'start-frame': imageInput(START),
        'end-frame': imageInput(END),
      });

      expect(input.duration).toBe(sent);
    });
  });

  describe('fal-ai/bytedance/seedance/v1/lite/reference-to-video', () => {
    const model = 'fal-ai/bytedance/seedance/v1/lite/reference-to-video';

    it('sends references in reference_image_urls', async () => {
      const input = await inputFor(videoNode(model, { prompt: '@Mara dances' }), {
        reference: [
          elementInput('Mara', 'a woman in a yellow raincoat', [{ value: REF_A }]),
          imageInput(PHOTO, 'data:image/png;base64,PHOTO'),
        ],
      });

      expect(input).toEqual({
        prompt: 'Mara (a woman in a yellow raincoat) dances',
        // Images on the Reference port come first, then the element's own.
        reference_image_urls: ['data:image/png;base64,PHOTO', REF_A],
      });
    });

    it('refuses a start frame, which the model has no input for', async () => {
      await expect(
        inputFor(videoNode(model, { prompt: 'a dance' }), {
          'start-frame': imageInput(START),
          reference: imageInput(REF_A),
        })
      ).rejects.toThrow(
        `Video: model "${model}" has no input for a start frame. Disconnect it or pick another model.`
      );
    });
  });

  describe('fal-ai/minimax/speech-02-hd', () => {
    const model = 'fal-ai/minimax/speech-02-hd';

    it('sends the script as text and asks for a file URL instead of hex data', async () => {
      const input = await inputFor(audioNode(model), {
        in: textInput('A short walk after lunch helps you focus.'),
      });

      expect(input).toEqual({
        text: 'A short walk after lunch helps you focus.',
        output_format: 'url',
      });
    });

    it('asks for a file URL even when the node stores another output format', async () => {
      const input = await inputFor(audioNode(model, { prompt: 'Hello', output_format: 'hex' }), {});

      expect(input).toEqual({ text: 'Hello', output_format: 'url' });
    });
  });

  describe('fal-ai/sync-lipsync/v2', () => {
    it('sends the clip as video_url and the speech as audio_url', async () => {
      const input = await inputFor(videoNode('fal-ai/sync-lipsync/v2'), {
        in: videoInput(CLIP, 'https://cdn.example.com/clip.mp4'),
        'audio-in': audioInput(SPEECH),
      });

      expect(input).toEqual({ video_url: 'https://cdn.example.com/clip.mp4', audio_url: SPEECH });
    });
  });

  describe('fal-ai/bytedance/omnihuman', () => {
    it('sends the portrait as image_url and the speech as audio_url', async () => {
      const input = await inputFor(videoNode('fal-ai/bytedance/omnihuman'), {
        'start-frame': imageInput(PHOTO, 'data:image/png;base64,PORTRAIT'),
        'audio-in': audioInput(SPEECH),
      });

      expect(input).toEqual({ image_url: 'data:image/png;base64,PORTRAIT', audio_url: SPEECH });
    });

    it('sends nothing for the node’s blank image and video URL fields', async () => {
      const input = await inputFor(videoNode('fal-ai/bytedance/omnihuman'), {
        'audio-in': audioInput(SPEECH),
        'start-frame': imageInput(START),
      });

      expect(Object.keys(input).sort()).toEqual(['audio_url', 'image_url']);
    });
  });
});
