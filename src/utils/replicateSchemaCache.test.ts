/**
 * Tests for replicateSchemaCache utility
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  fetchModelSchema,
  getInputMapping,
  getOutputType,
  buildReplicateInput,
  clearSchemaCache,
  getCachedSchema,
  getFileFields,
  normalizeSchema,
  type NormalizedInput,
  type NormalizedSchema,
} from './replicateSchemaCache';
import { UnsupportedRoleError } from '../engine/roles';

describe('replicateSchemaCache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSchemaCache();
  });

  describe('fetchModelSchema', () => {
    it('should fetch and normalize model schema', async () => {
      const mockModelData = {
        latest_version: {
          openapi_schema: {
            components: {
              schemas: {
                Input: {
                  properties: {
                    prompt: { type: 'string', description: 'Text prompt' },
                    width: { type: 'integer', default: 512 },
                  },
                  required: ['prompt'],
                },
                Output: {
                  type: 'array',
                  items: { format: 'uri' },
                },
              },
            },
          },
        },
      };

      invoke.mockResolvedValueOnce(mockModelData);

      const schema = await fetchModelSchema('owner/model-name');

      expect(invoke).toHaveBeenCalledWith('replicate_get_model', {
        owner: 'owner',
        modelName: 'model-name',
      });

      expect(schema.modelId).toBe('owner/model-name');
      expect(schema.inputs.prompt.type).toBe('string');
      expect(schema.inputs.prompt.required).toBe(true);
      expect(schema.inputs.width.default).toBe(512);
      expect(schema.outputs.type).toBe('array');
    });

    it('should handle model ID with version', async () => {
      const mockModelData = {
        latest_version: {
          openapi_schema: {
            components: {
              schemas: {
                Input: { properties: {} },
                Output: { type: 'string' },
              },
            },
          },
        },
      };

      invoke.mockResolvedValueOnce(mockModelData);

      await fetchModelSchema('owner/model-name:version-hash');

      expect(invoke).toHaveBeenCalledWith('replicate_get_model', {
        owner: 'owner',
        modelName: 'model-name',
      });
    });

    it('should use cached schema on subsequent calls', async () => {
      const mockModelData = {
        latest_version: {
          openapi_schema: {
            components: {
              schemas: {
                Input: { properties: {} },
                Output: { type: 'string' },
              },
            },
          },
        },
      };

      invoke.mockResolvedValueOnce(mockModelData);

      await fetchModelSchema('owner/model');
      await fetchModelSchema('owner/model');

      expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('should throw on invalid model ID', async () => {
      await expect(fetchModelSchema('invalid')).rejects.toThrow('Invalid model ID format');
    });

    it('should throw when no schema found', async () => {
      invoke.mockResolvedValueOnce({ latest_version: null });

      await expect(fetchModelSchema('owner/model')).rejects.toThrow('No schema found');
    });

    it('should resolve allOf references', async () => {
      const mockModelData = {
        latest_version: {
          openapi_schema: {
            components: {
              schemas: {
                aspect_ratio: {
                  type: 'string',
                  enum: ['1:1', '16:9', '9:16'],
                },
                Input: {
                  properties: {
                    ratio: {
                      allOf: [{ $ref: '#/components/schemas/aspect_ratio' }],
                      description: 'Aspect ratio',
                    },
                  },
                  required: [],
                },
                Output: { type: 'string' },
              },
            },
          },
        },
      };

      invoke.mockResolvedValueOnce(mockModelData);

      const schema = await fetchModelSchema('owner/model');

      expect(schema.inputs.ratio.type).toBe('string');
      expect(schema.inputs.ratio.enum).toEqual(['1:1', '16:9', '9:16']);
    });
  });

  describe('getInputMapping', () => {
    it('should map text prompt fields', () => {
      const schema = {
        inputs: {
          prompt: { type: 'string' },
          negative_prompt: { type: 'string' },
          text: { type: 'string' },
          description: { type: 'string' },
        },
      };

      const mapping = getInputMapping(schema);

      expect(mapping.text).toContain('prompt');
      expect(mapping.text).toContain('text');
      expect(mapping.text).toContain('description');
    });

    it('should map image URI fields', () => {
      const schema = {
        inputs: {
          image: { type: 'string', format: 'uri' },
          image_path: { type: 'string', format: 'data-uri' },
        },
      };

      const mapping = getInputMapping(schema);

      expect(mapping.image).toHaveLength(2);
      expect(mapping.image[0].field).toBe('image');
      expect(mapping.image[0].isArray).toBe(false);
    });

    it('should map array image fields', () => {
      const schema = {
        inputs: {
          images: {
            type: 'array',
            items: { format: 'uri' },
            contentMediaType: 'image/png',
          },
        },
      };

      const mapping = getInputMapping(schema);

      expect(mapping.image).toHaveLength(1);
      expect(mapping.image[0].field).toBe('images');
      expect(mapping.image[0].isArray).toBe(true);
    });

    it('should detect mask fields', () => {
      const schema = {
        inputs: {
          mask: { type: 'string', format: 'uri' },
          mask_image: { type: 'string', format: 'uri' },
        },
      };

      const mapping = getInputMapping(schema);

      expect(mapping.mask).toHaveLength(2);
    });

    it('should classify image fields based on mask presence', () => {
      // Without mask - img2img
      const schemaNoMask = {
        inputs: {
          image: { type: 'string', format: 'uri' },
        },
      };

      const mappingNoMask = getInputMapping(schemaNoMask);
      expect(mappingNoMask.image[0].role).toBe('img2img');

      // With mask - primary
      const schemaWithMask = {
        inputs: {
          image: { type: 'string', format: 'uri' },
          mask: { type: 'string', format: 'uri' },
        },
      };

      const mappingWithMask = getInputMapping(schemaWithMask);
      const imageField = mappingWithMask.image.find((f) => f.field === 'image');
      expect(imageField.role).toBe('primary');
    });

    it('should detect style reference fields', () => {
      const schema = {
        inputs: {
          style_image: { type: 'string', format: 'uri' },
          reference_img: { type: 'string', format: 'uri' },
        },
      };

      const mapping = getInputMapping(schema);

      const styleField = mapping.image.find((f) => f.field === 'style_image');
      const refField = mapping.image.find((f) => f.field === 'reference_img');

      expect(styleField.role).toBe('style_reference');
      expect(refField.role).toBe('style_reference');
    });

    it('should map video fields', () => {
      const schema = {
        inputs: {
          video: { type: 'string', format: 'uri', contentMediaType: 'video/mp4' },
          video_url: { type: 'string', format: 'uri' },
        },
      };

      const mapping = getInputMapping(schema);

      expect(mapping.video.length).toBeGreaterThanOrEqual(1);
    });

    it('should map audio fields', () => {
      const schema = {
        inputs: {
          audio: { type: 'string', format: 'uri', contentMediaType: 'audio/mpeg' },
          audio_file: { type: 'string', format: 'uri' },
        },
      };

      const mapping = getInputMapping(schema);

      expect(mapping.audio.length).toBeGreaterThanOrEqual(1);
    });

    it('should handle anyOf/oneOf definitions', () => {
      const schema = {
        inputs: {
          image: {
            anyOf: [{ type: 'string', format: 'uri' }, { type: 'null' }],
          },
        },
      };

      const mapping = getInputMapping(schema);

      expect(mapping.image).toHaveLength(1);
    });
  });

  describe('getOutputType', () => {
    it('should detect image output (array of URIs)', () => {
      const schema = {
        outputs: {
          type: 'array',
          items: { format: 'uri' },
        },
      };

      expect(getOutputType(schema)).toBe('image');
    });

    it('should detect image output (single URI)', () => {
      const schema = {
        outputs: {
          format: 'uri',
        },
      };

      expect(getOutputType(schema)).toBe('image');
    });

    it('should detect text output', () => {
      const schema = {
        outputs: {
          type: 'string',
        },
      };

      expect(getOutputType(schema)).toBe('text');
    });

    it('should return unknown for unrecognized output', () => {
      const schema = {
        outputs: {
          type: 'object',
        },
      };

      expect(getOutputType(schema)).toBe('unknown');
    });
  });

  describe('buildReplicateInput', () => {
    it('should map connected text inputs to prompt fields', () => {
      const schema = {
        inputs: {
          prompt: { type: 'string' },
          width: { type: 'integer', default: 512 },
        },
      };

      const connectedInputs = {
        text: ['A beautiful sunset'],
        image: [],
      };

      const input = buildReplicateInput(schema, connectedInputs, {});

      expect(input.prompt).toBe('A beautiful sunset');
    });

    it('should use node data prompt when no connected text', () => {
      const schema = {
        inputs: {
          prompt: { type: 'string' },
        },
      };

      const connectedInputs = { text: [], image: [] };
      const nodeData = { prompt: 'Node prompt' };

      const input = buildReplicateInput(schema, connectedInputs, nodeData);

      expect(input.prompt).toBe('Node prompt');
    });

    it('should map connected images to image fields', () => {
      const schema = {
        inputs: {
          image: { type: 'string', format: 'uri' },
        },
      };

      const connectedInputs = {
        text: [],
        image: ['https://example.com/img.png'],
      };

      const input = buildReplicateInput(schema, connectedInputs, {});

      expect(input.image).toBe('https://example.com/img.png');
    });

    it('should map array of images to array fields', () => {
      const schema = {
        inputs: {
          images: {
            type: 'array',
            items: { format: 'uri' },
          },
        },
      };

      const connectedInputs = {
        text: [],
        image: ['https://example.com/1.png', 'https://example.com/2.png'],
      };

      const input = buildReplicateInput(schema, connectedInputs, {});

      expect(input.images).toEqual(['https://example.com/1.png', 'https://example.com/2.png']);
    });

    it('should add node settings from nodeData', () => {
      const schema = {
        inputs: {
          width: { type: 'integer' },
          height: { type: 'integer' },
          steps: { type: 'integer', default: 20 },
        },
      };

      const connectedInputs = { text: [], image: [] };
      const nodeData = { width: 1024, height: 768 };

      const input = buildReplicateInput(schema, connectedInputs, nodeData);

      expect(input.width).toBe(1024);
      expect(input.height).toBe(768);
      expect(input.steps).toBe(20); // default value
    });

    it('should handle camelCase to snake_case field mapping', () => {
      const schema = {
        inputs: {
          num_steps: { type: 'integer' },
          cfg_scale: { type: 'number' },
        },
      };

      const connectedInputs = { text: [], image: [] };
      const nodeData = { numSteps: 30, cfgScale: 7.5 };

      const input = buildReplicateInput(schema, connectedInputs, nodeData);

      expect(input.num_steps).toBe(30);
      expect(input.cfg_scale).toBe(7.5);
    });

    it('should map video inputs', () => {
      const schema = {
        inputs: {
          video: { type: 'string', format: 'uri', contentMediaType: 'video/mp4' },
        },
      };

      const connectedInputs = {
        text: [],
        image: [],
        video: ['https://example.com/video.mp4'],
      };

      const input = buildReplicateInput(schema, connectedInputs, {});

      expect(input.video).toBe('https://example.com/video.mp4');
    });

    it('should map audio inputs', () => {
      const schema = {
        inputs: {
          audio: { type: 'string', format: 'uri', contentMediaType: 'audio/mpeg' },
        },
      };

      const connectedInputs = {
        text: [],
        image: [],
        audio: ['https://example.com/audio.mp3'],
      };

      const input = buildReplicateInput(schema, connectedInputs, {});

      expect(input.audio).toBe('https://example.com/audio.mp3');
    });

    it('should not override connected inputs with node data', () => {
      const schema = {
        inputs: {
          prompt: { type: 'string' },
        },
      };

      const connectedInputs = {
        text: ['Connected prompt'],
        image: [],
      };
      const nodeData = { prompt: 'Node prompt' };

      const input = buildReplicateInput(schema, connectedInputs, nodeData);

      expect(input.prompt).toBe('Connected prompt');
    });
  });

  describe('clearSchemaCache', () => {
    it('should clear the cache', async () => {
      const mockModelData = {
        latest_version: {
          openapi_schema: {
            components: {
              schemas: {
                Input: { properties: {} },
                Output: { type: 'string' },
              },
            },
          },
        },
      };

      invoke.mockResolvedValue(mockModelData);

      await fetchModelSchema('owner/model');
      expect(getCachedSchema('owner/model')).toBeDefined();

      clearSchemaCache();
      expect(getCachedSchema('owner/model')).toBeUndefined();
    });
  });

  describe('getCachedSchema', () => {
    it('should return undefined for uncached model', () => {
      expect(getCachedSchema('owner/model')).toBeUndefined();
    });

    it('should return cached schema', async () => {
      const mockModelData = {
        latest_version: {
          openapi_schema: {
            components: {
              schemas: {
                Input: { properties: { prompt: { type: 'string' } } },
                Output: { type: 'string' },
              },
            },
          },
        },
      };

      invoke.mockResolvedValueOnce(mockModelData);

      await fetchModelSchema('owner/model');
      const cached = getCachedSchema('owner/model');

      expect(cached).toBeDefined();
      expect(cached.inputs.prompt).toBeDefined();
    });
  });
});

// =============================================================================
// Named schemas, file inputs, roles and fitting settings to the model
// =============================================================================

const makeSchema = (inputs: Record<string, Partial<NormalizedInput>>): NormalizedSchema => ({
  modelId: 'owner/model',
  inputs: Object.fromEntries(
    Object.entries(inputs).map(([name, def], index) => [
      name,
      { required: false, order: index, ...def },
    ])
  ),
  outputs: {},
  required: [],
});

const uri = { type: 'string', format: 'uri' };
const uriList = { type: 'array', items: { type: 'string', format: 'uri' } };

describe('normalizeSchema', () => {
  it('reads Input and Output by default', () => {
    const schema = normalizeSchema(
      {
        components: {
          schemas: {
            Input: {
              properties: { prompt: { type: 'string', 'x-order': 1 }, seed: { type: 'integer' } },
              required: ['prompt'],
            },
            Output: { type: 'string', format: 'uri' },
          },
        },
      },
      'owner/model'
    );

    expect(schema.modelId).toBe('owner/model');
    expect(schema.required).toEqual(['prompt']);
    expect(schema.inputs.prompt).toMatchObject({ type: 'string', required: true, order: 1 });
    expect(schema.inputs.seed).toMatchObject({ type: 'integer', required: false, order: 999 });
    expect(schema.outputs).toEqual({ type: 'string', format: 'uri', items: undefined });
  });

  it('reads the schemas it is pointed at by name', () => {
    const schema = normalizeSchema(
      {
        components: {
          schemas: {
            Input: { properties: { wrong: { type: 'string' } } },
            KlingInput: { properties: { image_url: { type: 'string' } }, required: ['image_url'] },
            KlingOutput: { type: 'object' },
          },
        },
      },
      'fal-ai/kling',
      { input: 'KlingInput', output: 'KlingOutput' }
    );

    expect(Object.keys(schema.inputs)).toEqual(['image_url']);
    expect(schema.inputs.image_url.required).toBe(true);
    expect(schema.outputs.type).toBe('object');
  });

  it('returns no inputs when the named input schema does not exist', () => {
    const schema = normalizeSchema(
      { components: { schemas: { Input: { properties: { prompt: { type: 'string' } } } } } },
      'fal-ai/missing',
      { input: 'MissingInput' }
    );

    expect(schema.inputs).toEqual({});
    expect(schema.required).toEqual([]);
    expect(schema.outputs).toEqual({});
  });

  it('resolves a property that points straight at a shared schema', () => {
    const schema = normalizeSchema(
      {
        components: {
          schemas: {
            Input: {
              properties: {
                aspect_ratio: { $ref: '#/components/schemas/AspectRatio' },
                voice_setting: {
                  $ref: '#/components/schemas/VoiceSetting',
                  description: 'How the voice sounds',
                  default: { speed: 1 },
                },
              },
            },
            AspectRatio: { type: 'string', enum: ['16:9', '9:16'], default: '16:9' },
            VoiceSetting: { type: 'object', description: 'Shared description' },
          },
        },
      },
      'fal-ai/model'
    );

    expect(schema.inputs.aspect_ratio).toMatchObject({
      type: 'string',
      enum: ['16:9', '9:16'],
      default: '16:9',
    });
    // What the property says itself wins over the shared schema.
    expect(schema.inputs.voice_setting).toMatchObject({
      type: 'object',
      description: 'How the voice sounds',
      default: { speed: 1 },
    });
  });

  it('leaves a property untyped when its reference points nowhere', () => {
    const schema = normalizeSchema(
      {
        components: {
          schemas: { Input: { properties: { style: { $ref: '#/components/schemas/Gone' } } } },
        },
      },
      'owner/model'
    );

    expect(schema.inputs.style.type).toBeUndefined();
    expect(schema.inputs.style.enum).toBeUndefined();
  });

  it('still resolves allOf references', () => {
    const schema = normalizeSchema(
      {
        components: {
          schemas: {
            Input: {
              properties: {
                duration: { allOf: [{ $ref: '#/components/schemas/duration' }], default: 8 },
              },
            },
            duration: { type: 'integer', enum: [4, 6, 8] as unknown as string[] },
          },
        },
      },
      'google/veo-3.1'
    );

    expect(schema.inputs.duration).toMatchObject({ type: 'integer', enum: [4, 6, 8], default: 8 });
  });
});

describe('getFileFields', () => {
  it('lists single and list file inputs, whatever they are called', () => {
    const schema = makeSchema({
      prompt: { type: 'string' },
      image: uri,
      last_frame: uri,
      reference_images: uriList,
      audio: uri,
      seed: { type: 'integer' },
    });

    expect(getFileFields(schema)).toEqual([
      { field: 'image', isArray: false },
      { field: 'last_frame', isArray: false },
      { field: 'reference_images', isArray: true },
      { field: 'audio', isArray: false },
    ]);
  });

  it('counts plain strings named ..._url and lists named ..._urls as file inputs', () => {
    const schema = makeSchema({
      prompt: { type: 'string' },
      image_url: { type: 'string' },
      tail_image_url: { type: 'string' },
      reference_image_urls: { type: 'array', items: { type: 'string' } },
      url: { type: 'string' },
    });

    expect(getFileFields(schema)).toEqual([
      { field: 'image_url', isArray: false },
      { field: 'tail_image_url', isArray: false },
      { field: 'reference_image_urls', isArray: true },
      { field: 'url', isArray: false },
    ]);
  });

  it('does not take words that merely end in "url" or other strings for file inputs', () => {
    const schema = makeSchema({
      prompt: { type: 'string' },
      curl: { type: 'string' },
      image_url_prefix: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      strength_url: { type: 'number' },
    });

    expect(getFileFields(schema)).toEqual([]);
  });

  it('recognises the other file formats and media types', () => {
    const schema = makeSchema({
      a: { type: 'string', format: 'data-uri' },
      b: { type: 'string', format: 'binary' },
      c: { type: 'string', format: 'base64' },
      d: { type: 'string', contentMediaType: 'image/png' },
      e: { type: 'array', items: { type: 'string', contentMediaType: 'video/mp4' } },
      f: { type: 'string', format: 'date-time' },
    });

    expect(getFileFields(schema).map((entry) => entry.field)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('leaves mask inputs out', () => {
    const schema = makeSchema({ image: uri, mask: uri, mask_image_url: { type: 'string' } });

    expect(getFileFields(schema)).toEqual([{ field: 'image', isArray: false }]);
  });

  it('reads the type of an optional (anyOf) input', () => {
    const schema = makeSchema({
      image: { anyOf: [{ type: 'string', format: 'uri' }, { type: 'null' }] },
      images: { anyOf: [{ type: 'array', items: { type: 'string', format: 'uri' } }] },
    });

    expect(getFileFields(schema)).toEqual([
      { field: 'image', isArray: false },
      { field: 'images', isArray: true },
    ]);
  });
});

describe('getInputMapping for fal.ai field names', () => {
  it('maps ..._url strings by the media they name and keeps them out of the prompts', () => {
    const mapping = getInputMapping(
      makeSchema({
        prompt: { type: 'string' },
        image_url: { type: 'string' },
        video_url: { type: 'string' },
        audio_url: { type: 'string' },
        image_urls: { type: 'array', items: { type: 'string' } },
        text_url: { type: 'string' },
      })
    );

    expect(mapping.text).toEqual(['prompt']);
    expect(mapping.image.map((entry) => [entry.field, entry.isArray])).toEqual([
      ['image_url', false],
      ['image_urls', true],
    ]);
    expect(mapping.video).toEqual([{ field: 'video_url', isArray: false }]);
    expect(mapping.audio).toEqual([{ field: 'audio_url', isArray: false }]);
  });
});

describe('buildReplicateInput: the prompt field', () => {
  it('uses "prompt" even when the schema lists other prompt fields first', () => {
    const schema = makeSchema({
      negative_prompt: { type: 'string' },
      prompt_upsampling_text: { type: 'string' },
      prompt: { type: 'string' },
    });

    expect(buildReplicateInput(schema, { text: ['a cat'] }, {})).toEqual({ prompt: 'a cat' });
  });

  it('uses a field that contains "prompt" but is not the negative prompt', () => {
    const schema = makeSchema({
      negative_prompt: { type: 'string' },
      text_prompt: { type: 'string' },
    });

    expect(buildReplicateInput(schema, { text: ['a cat'] }, {})).toEqual({ text_prompt: 'a cat' });
  });

  it('uses "text" for speech models that have no prompt', () => {
    const schema = makeSchema({
      voice_description: { type: 'string' },
      text: { type: 'string' },
    });

    expect(buildReplicateInput(schema, {}, { prompt: 'Hello there' })).toEqual({
      text: 'Hello there',
    });
  });

  it('sends no prompt to a model without a text field', () => {
    const schema = makeSchema({ video: uri, audio: uri });

    expect(
      buildReplicateInput(schema, { text: ['ignored'], video: ['v.mp4'], audio: ['a.wav'] }, {})
    ).toEqual({ video: 'v.mp4', audio: 'a.wav' });
  });
});

describe('buildReplicateInput: node data that is not a model input', () => {
  it('never sends node-only keys, even when the model has inputs with those names', () => {
    const schema = makeSchema({
      prompt: { type: 'string' },
      model: { type: 'string' },
      provider: { type: 'string' },
      title: { type: 'string' },
      customTitle: { type: 'string' },
      metadata: { type: 'string' },
      handles: { type: 'string' },
      output: { type: 'string' },
      outputs: { type: 'string' },
      outputKey: { type: 'string' },
      status: { type: 'string' },
      error: { type: 'string' },
    });

    const input = buildReplicateInput(
      schema,
      {},
      {
        prompt: 'a cat',
        model: 'owner/model',
        provider: 'replicate',
        title: 'My node',
        customTitle: 'Renamed',
        metadata: 'Earlier run',
        handles: 'in,out',
        output: 'https://replicate.delivery/old.png',
        outputs: 'https://replicate.delivery/old.png',
        outputKey: 'abc-123',
        status: 'done',
        error: 'An old error',
      }
    );

    expect(input).toEqual({ prompt: 'a cat' });
  });

  // Suspected bug (low impact): the node-only check looks at `custom_title`, then reads
  // `customTitle` anyway, so the node's title and output key are sent.
  it('never sends node-only keys to inputs named in snake_case either', () => {
    const schema = makeSchema({
      prompt: { type: 'string' },
      custom_title: { type: 'string' },
      output_key: { type: 'string' },
    });

    const input = buildReplicateInput(
      schema,
      {},
      { prompt: 'a cat', customTitle: 'Renamed', outputKey: 'abc-123' }
    );

    expect(input).toEqual({ prompt: 'a cat' });
  });

  it('still sends the model’s own default for an input that shares a node-only name', () => {
    const schema = makeSchema({
      prompt: { type: 'string' },
      model: { type: 'string', enum: ['dev', 'schnell'], default: 'dev' },
      output: { type: 'string', default: 'url' },
    });

    const input = buildReplicateInput(
      schema,
      {},
      { prompt: 'a cat', model: 'owner/model', output: 'https://replicate.delivery/old.png' }
    );

    expect(input).toEqual({ prompt: 'a cat', model: 'dev', output: 'url' });
  });

  it('sends nothing for node data the model has no input for', () => {
    const schema = makeSchema({ prompt: { type: 'string' } });

    const input = buildReplicateInput(
      schema,
      {},
      { prompt: 'a cat', width: 1024, numOutputs: 2, destinationFolder: '/x', executionOrder: 3 }
    );

    expect(input).toEqual({ prompt: 'a cat' });
  });

  it('reads camelCase settings and the image-count aliases', () => {
    const settings = { aspectRatio: '16:9', negativePrompt: 'blurry', numOutputs: 3 };

    expect(
      buildReplicateInput(
        makeSchema({
          aspect_ratio: { type: 'string' },
          negative_prompt: { type: 'string' },
          num_outputs: { type: 'integer' },
        }),
        {},
        settings
      )
    ).toEqual({ aspect_ratio: '16:9', negative_prompt: 'blurry', num_outputs: 3 });
    expect(
      buildReplicateInput(makeSchema({ num_images: { type: 'integer' } }), {}, settings)
    ).toEqual({ num_images: 3 });
    expect(
      buildReplicateInput(makeSchema({ max_images: { type: 'integer' } }), {}, settings)
    ).toEqual({ max_images: 3 });
  });

  it('prefers the setting stored under the model’s own field name', () => {
    const schema = makeSchema({ aspect_ratio: { type: 'string' } });

    expect(buildReplicateInput(schema, {}, { aspect_ratio: '1:1', aspectRatio: '16:9' })).toEqual({
      aspect_ratio: '1:1',
    });
  });

  it('treats a null or undefined setting as not set, so the default applies', () => {
    const schema = makeSchema({
      seed: { type: 'integer' },
      steps: { type: 'integer', default: 28 },
    });

    expect(buildReplicateInput(schema, {}, { seed: null, steps: undefined })).toEqual({
      steps: 28,
    });
  });
});

describe('buildReplicateInput: fitting settings to the model', () => {
  const build = (definition: Partial<NormalizedInput>, value: unknown): unknown =>
    buildReplicateInput(makeSchema({ setting: definition }), {}, { setting: value }).setting;

  it('keeps a number that is one of a whole-number field’s choices', () => {
    const duration = { type: 'integer', enum: [4, 6, 8] as unknown as string[] };

    expect(build(duration, 6)).toBe(6);
    expect(build(duration, 8)).toBe(8);
  });

  it('moves a number to the nearest choice, the smaller one on a tie', () => {
    const duration = { type: 'integer', enum: [4, 6, 8] as unknown as string[] };

    expect(build(duration, 5)).toBe(4);
    expect(build(duration, 7)).toBe(6);
    expect(build(duration, 7.5)).toBe(8);
    expect(build(duration, 1)).toBe(4);
    expect(build(duration, 30)).toBe(8);
  });

  it('sends a number as the matching text choice of a text field', () => {
    expect(build({ type: 'string', enum: ['5', '10'] }, 5)).toBe('5');
    expect(build({ type: 'string', enum: ['5', '10'] }, 10)).toBe('10');
    expect(build({ type: 'string', enum: ['4s', '6s', '8s'] }, 6)).toBe('6s');
  });

  it('moves a number to the nearest text choice', () => {
    expect(build({ type: 'string', enum: ['5', '10'] }, 7)).toBe('5');
    expect(build({ type: 'string', enum: ['5', '10'] }, 9)).toBe('10');
    expect(build({ type: 'string', enum: ['4s', '6s', '8s'] }, 5)).toBe('4s');
    expect(build({ type: 'string', enum: ['4s', '6s', '8s'] }, 12)).toBe('8s');
  });

  it('clamps a number to the field’s minimum and maximum', () => {
    const range = { type: 'number', minimum: 0.5, maximum: 2 };

    expect(build(range, 1.25)).toBe(1.25);
    expect(build(range, 0.1)).toBe(0.5);
    expect(build(range, 9)).toBe(2);
  });

  it('rounds a number for a whole-number field, after clamping', () => {
    const whole = { type: 'integer', minimum: 4, maximum: 12 };

    expect(build(whole, 5.4)).toBe(5);
    expect(build(whole, 5.5)).toBe(6);
    expect(build(whole, 3.2)).toBe(4);
    expect(build(whole, 12.4)).toBe(12);
    expect(build({ type: 'number' }, 5.4)).toBe(5.4);
  });

  it('sends a number as text to a free-text field', () => {
    expect(build({ type: 'string' }, 5)).toBe('5');
    expect(build({ type: 'string' }, 0)).toBe('0');
  });

  it('sends numeric text as a number to a number field', () => {
    expect(build({ type: 'integer' }, '8')).toBe(8);
    expect(build({ type: 'number' }, ' 0.5 ')).toBe(0.5);
  });

  it('keeps a text choice the field offers and drops one it does not', () => {
    const resolution = { type: 'string', enum: ['720p', '1080p'] };

    expect(build(resolution, '1080p')).toBe('1080p');
    expect(build(resolution, '2160p')).toBeUndefined();
  });

  it('falls back to the model’s default when a leftover choice is dropped', () => {
    expect(build({ type: 'string', enum: ['720p', '1080p'], default: '720p' }, '4k')).toBe('720p');
  });

  // Suspected bug (low impact): a number setting stored as blank text is sent as "".
  it('leaves out a blank text value for a number field, so the default applies', () => {
    const schema = makeSchema({
      seed: { type: 'integer' },
      steps: { type: 'integer', default: 28 },
    });

    expect(buildReplicateInput(schema, {}, { seed: '', steps: ' ' })).toEqual({ steps: 28 });
  });

  it('reads the type of an optional (anyOf) field', () => {
    const optionalWhole = {
      anyOf: [{ type: 'integer', minimum: 1, maximum: 4 }, { type: 'null' }],
    };

    expect(build(optionalWhole, 9)).toBe(4);
    expect(build(optionalWhole, '3')).toBe(3);
  });

  it('passes booleans, free text and objects through unchanged', () => {
    expect(build({ type: 'boolean' }, false)).toBe(false);
    expect(build({ type: 'string' }, 'cinematic')).toBe('cinematic');
    expect(build({ type: 'object' }, { width: 1024, height: 768 })).toEqual({
      width: 1024,
      height: 768,
    });
  });

  it('does not refit a value that comes from a connection', () => {
    const schema = makeSchema({
      prompt: { type: 'string', enum: ['only this'] },
      image: uri,
    });

    expect(buildReplicateInput(schema, { text: ['anything else'], image: ['a.png'] }, {})).toEqual({
      prompt: 'anything else',
      image: 'a.png',
    });
  });
});

describe('buildReplicateInput: defaults', () => {
  it('leaves out a field whose default is null, so the model picks (a random seed)', () => {
    const schema = makeSchema({
      prompt: { type: 'string' },
      seed: { type: 'integer', nullable: true, default: null },
      output_format: { type: 'string', default: 'mp3' },
    });

    expect(buildReplicateInput(schema, {}, { prompt: 'a folk song', seed: null })).toEqual({
      prompt: 'a folk song',
      output_format: 'mp3',
    });
  });
});

describe('buildReplicateInput: video and audio clips', () => {
  const videoList = { type: 'array', items: { type: 'string', format: 'uri' } };

  it('edits the clip: it goes to the main video input, not also to the motion references', () => {
    const schema = makeSchema({
      prompt: { type: 'string' },
      base_video: uri,
      reference_videos: videoList,
    });

    expect(buildReplicateInput(schema, { video: ['clip.mp4'] }, { prompt: 'claymation' })).toEqual({
      prompt: 'claymation',
      base_video: 'clip.mp4',
    });
  });

  it('uses the reference input when the model has no other video input', () => {
    const schema = makeSchema({ prompt: { type: 'string' }, reference_videos: videoList });

    expect(buildReplicateInput(schema, { video: ['clip.mp4'] }, {})).toEqual({
      reference_videos: ['clip.mp4'],
    });
  });

  it('sends several clips to a list input when the model has one', () => {
    const schema = makeSchema({ video: uri, videos: videoList });

    expect(buildReplicateInput(schema, { video: ['a.mp4', 'b.mp4'] }, {})).toEqual({
      videos: ['a.mp4', 'b.mp4'],
    });
  });

  it('sends a voice track to one audio input', () => {
    const schema = makeSchema({ audio: uri, reference_audios: videoList });

    expect(buildReplicateInput(schema, { audio: ['voice.wav'] }, {})).toEqual({
      audio: 'voice.wav',
    });
  });
});

describe('buildReplicateInput: images without a role', () => {
  it('sends one image to one field, not to every field that takes an image', () => {
    const schema = makeSchema({
      prompt: { type: 'string' },
      image: uri,
      control_image: uri,
      start_image: uri,
      end_image: uri,
    });

    expect(buildReplicateInput(schema, { image: ['a.png'] }, { prompt: 'a cat' })).toEqual({
      prompt: 'a cat',
      image: 'a.png',
    });
  });

  it('prefers the general image input over a style or reference input', () => {
    const schema = makeSchema({ style_reference: uri, image: uri });

    expect(buildReplicateInput(schema, { image: ['a.png'] }, {})).toEqual({ image: 'a.png' });
  });

  it('uses a reference input when the model has no other image input', () => {
    const schema = makeSchema({ prompt: { type: 'string' }, style_reference_images: uriList });

    expect(buildReplicateInput(schema, { image: ['a.png', 'b.png'] }, {})).toEqual({
      style_reference_images: ['a.png', 'b.png'],
    });
  });

  it('sends several images to the list field when the model has one', () => {
    const schema = makeSchema({ image: uri, input_images: uriList });

    expect(buildReplicateInput(schema, { image: ['a.png', 'b.png'] }, {})).toEqual({
      input_images: ['a.png', 'b.png'],
    });
  });

  it('sends a single image to the first general field in schema order', () => {
    const schema = makeSchema({ image: uri, input_images: uriList });

    expect(buildReplicateInput(schema, { image: ['a.png'] }, {})).toEqual({ image: 'a.png' });
  });

  it('wraps a single image for a list field', () => {
    const schema = makeSchema({ image_input: uriList });

    expect(buildReplicateInput(schema, { image: ['a.png'] }, {})).toEqual({
      image_input: ['a.png'],
    });
  });

  it('does not send images to the image field of an inpainting model', () => {
    const schema = makeSchema({ prompt: { type: 'string' }, image: uri, mask: uri });

    expect(buildReplicateInput(schema, { image: ['a.png'] }, { prompt: 'a cat' })).toEqual({
      prompt: 'a cat',
    });
  });

  it('behaves the same with no roles, undefined roles and empty roles', () => {
    const schema = makeSchema({ prompt: { type: 'string' }, image: uri });
    const connected = { text: ['a cat'], image: ['a.png'] };
    const expected = { prompt: 'a cat', image: 'a.png' };

    expect(buildReplicateInput(schema, connected, {})).toEqual(expected);
    expect(buildReplicateInput(schema, connected, {}, undefined)).toEqual(expected);
    expect(buildReplicateInput(schema, connected, {}, { references: [] })).toEqual(expected);
  });
});

describe('buildReplicateInput: images with a role', () => {
  const video = makeSchema({
    prompt: { type: 'string' },
    image: uri,
    last_frame: uri,
    reference_images: uriList,
  });

  it('places the start frame, the end frame and the references', () => {
    expect(
      buildReplicateInput(
        video,
        { text: ['waves'] },
        {},
        { startFrame: 'start.png', endFrame: 'end.png', references: ['a.png', 'b.png'] }
      )
    ).toEqual({
      prompt: 'waves',
      image: 'start.png',
      last_frame: 'end.png',
      reference_images: ['a.png', 'b.png'],
    });
  });

  it('places each role on its own', () => {
    expect(buildReplicateInput(video, {}, {}, { startFrame: 's.png', references: [] })).toEqual({
      image: 's.png',
    });
    expect(buildReplicateInput(video, {}, {}, { endFrame: 'e.png', references: [] })).toEqual({
      last_frame: 'e.png',
    });
    expect(buildReplicateInput(video, {}, {}, { references: ['r.png'] })).toEqual({
      reference_images: ['r.png'],
    });
  });

  it('wraps a frame for a list field and unwraps a reference for a single field', () => {
    const schema = makeSchema({ first_frame_image: uriList, subject_reference: uri });

    expect(
      buildReplicateInput(schema, {}, {}, { startFrame: 's.png', references: ['a.png'] })
    ).toEqual({ first_frame_image: ['s.png'], subject_reference: 'a.png' });
  });

  it('refuses two references for a single reference field', () => {
    const schema = makeSchema({ first_frame_image: uriList, subject_reference: uri });

    expect(() =>
      buildReplicateInput(schema, {}, {}, { startFrame: 's.png', references: ['a.png', 'b.png'] })
    ).toThrow('The model accepts a single image input, but 2 are connected.');
  });

  it('uses element images where there is room and leaves them out where there is none', () => {
    const single = makeSchema({ first_frame_image: uriList, subject_reference: uri });
    const none = makeSchema({ prompt: { type: 'string' }, image: uri });
    const optionalReferences = ['el-a.png', 'el-b.png'];

    // One slot: the image on the Reference port has it.
    expect(
      buildReplicateInput(single, {}, {}, { references: ['a.png'], optionalReferences })
    ).toEqual({ subject_reference: 'a.png' });
    // One slot, nothing else connected: the element's first image.
    expect(buildReplicateInput(single, {}, {}, { references: [], optionalReferences })).toEqual({
      subject_reference: 'el-a.png',
    });
    // A video model whose only image input is its first frame: left out.
    expect(
      buildReplicateInput(
        none,
        {},
        { prompt: 'x' },
        { references: [], optionalReferences, ownReferenceField: true }
      )
    ).toEqual({ prompt: 'x' });
    // An image model with one image input: the image to edit keeps it.
    expect(
      buildReplicateInput(
        none,
        { image: ['edit.png'] },
        { prompt: 'x' },
        { references: [], optionalReferences }
      )
    ).toEqual({ prompt: 'x', image: 'edit.png' });
  });

  it('prefers the dedicated start field over a general image field', () => {
    const schema = makeSchema({ image: uri, start_image: uri, end_image: uri });

    expect(
      buildReplicateInput(
        schema,
        {},
        {},
        { startFrame: 's.png', endFrame: 'e.png', references: [] }
      )
    ).toEqual({ start_image: 's.png', end_image: 'e.png' });
  });

  it.each([
    ['startFrame', { startFrame: 's.png', references: [] }, { prompt: { type: 'string' } }],
    [
      'endFrame',
      { startFrame: 's.png', endFrame: 'e.png', references: [] },
      { prompt: { type: 'string' }, image: uri },
    ],
    [
      'reference',
      { startFrame: 's.png', references: ['r.png'] },
      { prompt: { type: 'string' }, image: uri },
    ],
    ['reference', { references: ['r.png'] }, { prompt: { type: 'string' } }],
  ] as const)(
    'throws UnsupportedRoleError(%s) when the model has no such input',
    (role, roles, inputs) => {
      let thrown: unknown;
      try {
        buildReplicateInput(
          makeSchema(inputs),
          { text: ['waves'] },
          {},
          { ...roles, references: [...roles.references] }
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(UnsupportedRoleError);
      expect((thrown as UnsupportedRoleError).role).toBe(role);
    }
  );

  it('does not use a mask input for a role', () => {
    const schema = makeSchema({ prompt: { type: 'string' }, start_image_mask: uri });

    expect(() =>
      buildReplicateInput(schema, {}, {}, { startFrame: 's.png', references: [] })
    ).toThrow(UnsupportedRoleError);
  });

  it('sends connected images and references together when the model has one image list', () => {
    const schema = makeSchema({ prompt: { type: 'string' }, image_input: uriList });

    expect(
      buildReplicateInput(schema, { image: ['edit.png'] }, {}, { references: ['a.png', 'b.png'] })
    ).toEqual({ image_input: ['edit.png', 'a.png', 'b.png'] });
  });

  it('sends references alone to that one image list', () => {
    const schema = makeSchema({ prompt: { type: 'string' }, images: uriList });

    expect(buildReplicateInput(schema, {}, {}, { references: ['a.png'] })).toEqual({
      images: ['a.png'],
    });
  });

  it('does not let a setting overwrite a role image', () => {
    const schema = makeSchema({
      image_url: { type: 'string' },
      tail_image_url: { type: 'string' },
    });

    expect(
      buildReplicateInput(
        schema,
        {},
        { imageUrl: 'https://example.com/own.png', tailImageUrl: 'https://example.com/tail.png' },
        { startFrame: 's.png', endFrame: 'e.png', references: [] }
      )
    ).toEqual({ image_url: 's.png', tail_image_url: 'e.png' });
  });

  it('does not change the roles or connections it was given', () => {
    const connected = { text: ['waves'], image: ['edit.png'] };
    const roles = { startFrame: 's.png', references: ['a.png'] };
    const schema = makeSchema({
      prompt: { type: 'string' },
      start_image: uri,
      image_input: uriList,
    });

    buildReplicateInput(schema, connected, {}, roles);

    expect(connected).toEqual({ text: ['waves'], image: ['edit.png'] });
    expect(roles).toEqual({ startFrame: 's.png', references: ['a.png'] });
  });
});
