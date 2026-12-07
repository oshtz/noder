import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  clearFalSchemaCache,
  fetchFalSchema,
  findFalInputSchemaName,
  normalizeFalSchema,
} from './falSchema';
import { getFileFields, getInputMapping } from './replicateSchemaCache';

// `invoke` is mocked globally in src/test-setup.js.
const mockInvoke = vi.mocked(invoke);

/** An OpenAPI document shaped like the ones fal.ai publishes per endpoint. */
const falDocument = (
  endpoint: string,
  name: string,
  properties: Record<string, unknown>,
  required: string[] = [],
  extraSchemas: Record<string, unknown> = {}
) => ({
  openapi: '3.0.4',
  paths: {
    [`/${endpoint}/requests/{request_id}/status`]: { get: {} },
    [`/${endpoint}`]: {
      post: {
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: `#/components/schemas/${name}Input` } },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      QueueStatus: { type: 'object', properties: { status: { type: 'string' } } },
      [`${name}Input`]: { type: 'object', properties, required },
      [`${name}Output`]: {
        type: 'object',
        properties: { video: { $ref: '#/components/schemas/File' } },
      },
      ...extraSchemas,
    },
  },
});

const KLING_ENDPOINT = 'fal-ai/kling-video/v2.1/pro/image-to-video';
const klingDocument = () =>
  falDocument(
    KLING_ENDPOINT,
    'KlingVideoV21ProImageToVideo',
    {
      prompt: { type: 'string', maxLength: 2500, description: 'The prompt' },
      image_url: { type: 'string', description: 'URL of the image to be used for the video' },
      tail_image_url: { type: 'string' },
      duration: { type: 'string', enum: ['5', '10'], default: '5' },
      negative_prompt: { type: 'string', default: 'blur, distort, and low quality' },
      cfg_scale: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
    },
    ['prompt', 'image_url']
  );

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  mockInvoke.mockReset();
  clearFalSchemaCache();
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe('findFalInputSchemaName', () => {
  it('follows the request body of the endpoint’s POST path', () => {
    expect(findFalInputSchemaName(klingDocument())).toBe('KlingVideoV21ProImageToVideoInput');
  });

  it('follows the reference even when the schema is not called ...Input', () => {
    expect(
      findFalInputSchemaName({
        paths: {
          '/fal-ai/custom': {
            post: {
              requestBody: {
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/Request' } },
                },
              },
            },
          },
        },
        components: { schemas: { SomethingInput: {}, Request: {} } },
      })
    ).toBe('Request');
  });

  it('skips paths without a JSON request body', () => {
    expect(
      findFalInputSchemaName({
        paths: {
          '/status': {},
          '/upload': { post: { requestBody: { content: { 'multipart/form-data': {} } } } },
          '/run': {
            post: {
              requestBody: {
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/RunInput' } },
                },
              },
            },
          },
        },
        components: { schemas: { RunInput: {} } },
      })
    ).toBe('RunInput');
  });

  it('falls back to the first schema named ...Input when the reference points nowhere', () => {
    expect(
      findFalInputSchemaName({
        paths: {
          '/run': {
            post: {
              requestBody: {
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Gone' } } },
              },
            },
          },
        },
        components: { schemas: { Status: {}, FluxDevInput: {}, OtherInput: {} } },
      })
    ).toBe('FluxDevInput');
  });

  it('falls back to a schema named ...Input when the document has no paths', () => {
    expect(
      findFalInputSchemaName({ components: { schemas: { FluxDevOutput: {}, FluxDevInput: {} } } })
    ).toBe('FluxDevInput');
  });

  it('does not mistake a schema that merely contains "Input" for the input', () => {
    expect(
      findFalInputSchemaName({ components: { schemas: { InputImage: {}, Output: {} } } })
    ).toBe(null);
  });

  it('finds nothing in an empty document', () => {
    expect(findFalInputSchemaName({})).toBeNull();
    expect(findFalInputSchemaName({ paths: {}, components: { schemas: {} } })).toBeNull();
  });
});

describe('normalizeFalSchema', () => {
  it('normalizes the endpoint’s inputs with types, defaults, choices and required flags', () => {
    const schema = normalizeFalSchema(klingDocument(), KLING_ENDPOINT);

    expect(schema?.modelId).toBe(KLING_ENDPOINT);
    expect(schema?.required).toEqual(['prompt', 'image_url']);
    expect(Object.keys(schema?.inputs ?? {})).toEqual([
      'prompt',
      'image_url',
      'tail_image_url',
      'duration',
      'negative_prompt',
      'cfg_scale',
    ]);
    expect(schema?.inputs.prompt).toMatchObject({
      type: 'string',
      maxLength: 2500,
      required: true,
    });
    expect(schema?.inputs.image_url).toMatchObject({ type: 'string', required: true });
    expect(schema?.inputs.tail_image_url).toMatchObject({ type: 'string', required: false });
    expect(schema?.inputs.duration).toMatchObject({
      type: 'string',
      enum: ['5', '10'],
      default: '5',
      required: false,
    });
    expect(schema?.inputs.cfg_scale).toMatchObject({
      type: 'number',
      minimum: 0,
      maximum: 1,
      default: 0.5,
    });
  });

  it('reads plain-string ..._url fields as file inputs, not as prompts', () => {
    const schema = normalizeFalSchema(klingDocument(), KLING_ENDPOINT);
    if (!schema) throw new Error('expected a schema');

    expect(getFileFields(schema)).toEqual([
      { field: 'image_url', isArray: false },
      { field: 'tail_image_url', isArray: false },
    ]);
    expect(getInputMapping(schema).text).toEqual(['prompt', 'negative_prompt']);
  });

  it('reads ..._urls arrays of plain strings as file lists', () => {
    const schema = normalizeFalSchema(
      falDocument('fal-ai/nano-banana/edit', 'NanoBananaEdit', {
        prompt: { type: 'string' },
        image_urls: { type: 'array', items: { type: 'string' } },
      }),
      'fal-ai/nano-banana/edit'
    );
    if (!schema) throw new Error('expected a schema');

    expect(getFileFields(schema)).toEqual([{ field: 'image_urls', isArray: true }]);
    expect(getInputMapping(schema).image).toEqual([
      { field: 'image_urls', isArray: true, maxItems: undefined, role: 'img2img' },
    ]);
  });

  it('resolves a property that points straight at a shared schema', () => {
    const schema = normalizeFalSchema(
      falDocument(
        'fal-ai/minimax/speech-02-hd',
        'MinimaxSpeech02Hd',
        {
          text: { type: 'string' },
          voice_setting: {
            $ref: '#/components/schemas/VoiceSetting',
            description: 'Voice configuration settings',
          },
          output_format: { type: 'string', enum: ['url', 'hex'], default: 'hex' },
        },
        ['text'],
        {
          VoiceSetting: {
            type: 'object',
            title: 'VoiceSetting',
            properties: { voice_id: { type: 'string', default: 'Wise_Woman' } },
          },
        }
      ),
      'fal-ai/minimax/speech-02-hd'
    );

    expect(schema?.inputs.voice_setting).toMatchObject({
      type: 'object',
      description: 'Voice configuration settings',
      required: false,
    });
    expect(schema?.inputs.output_format).toMatchObject({ enum: ['url', 'hex'], default: 'hex' });
  });

  it('describes the output from the matching ...Output schema', () => {
    const schema = normalizeFalSchema(klingDocument(), KLING_ENDPOINT);

    expect(schema?.outputs).toEqual({ type: 'object', format: undefined, items: undefined });
  });

  it('returns null for something that is not a document', () => {
    expect(normalizeFalSchema(null, 'fal-ai/x')).toBeNull();
    expect(normalizeFalSchema(undefined, 'fal-ai/x')).toBeNull();
    expect(normalizeFalSchema('<html>Not found</html>', 'fal-ai/x')).toBeNull();
  });

  it('returns null when the document has no input schema', () => {
    expect(normalizeFalSchema({}, 'fal-ai/x')).toBeNull();
    expect(normalizeFalSchema({ components: { schemas: { Output: {} } } }, 'fal-ai/x')).toBeNull();
  });

  it('returns null when the input schema lists no inputs', () => {
    expect(
      normalizeFalSchema(
        { components: { schemas: { EmptyInput: { type: 'object' } } } },
        'fal-ai/x'
      )
    ).toBeNull();
    expect(
      normalizeFalSchema(
        { components: { schemas: { EmptyInput: { type: 'object', properties: {} } } } },
        'fal-ai/x'
      )
    ).toBeNull();
  });
});

describe('fetchFalSchema', () => {
  it('asks the desktop side for the endpoint’s document and normalizes it', async () => {
    mockInvoke.mockResolvedValue(klingDocument());

    const schema = await fetchFalSchema(KLING_ENDPOINT);

    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledWith('fal_model_schema', { model: KLING_ENDPOINT });
    expect(schema).toEqual(normalizeFalSchema(klingDocument(), KLING_ENDPOINT));
    expect(Object.keys(schema?.inputs ?? {})).toContain('tail_image_url');
  });

  it('asks only once per endpoint', async () => {
    mockInvoke.mockResolvedValue(klingDocument());

    const first = await fetchFalSchema(KLING_ENDPOINT);
    const second = await fetchFalSchema(KLING_ENDPOINT);

    expect(second).toBe(first);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('keeps the schemas of different endpoints apart', async () => {
    mockInvoke.mockImplementation(async (_command, args) => {
      const endpoint = (args as { model: string }).model;
      return falDocument(endpoint, 'Model', {
        [`${endpoint.split('/').pop()}_url`]: { type: 'string' },
      });
    });

    const a = await fetchFalSchema('fal-ai/a');
    const b = await fetchFalSchema('fal-ai/b');

    expect(Object.keys(a?.inputs ?? {})).toEqual(['a_url']);
    expect(Object.keys(b?.inputs ?? {})).toEqual(['b_url']);
    expect(a?.modelId).toBe('fal-ai/a');
    expect(b?.modelId).toBe('fal-ai/b');
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it('returns null when the request fails, without throwing', async () => {
    mockInvoke.mockRejectedValue(new Error('fal.ai is unreachable'));

    await expect(fetchFalSchema(KLING_ENDPOINT)).resolves.toBeNull();
  });

  it('returns null when the answer is not a usable document', async () => {
    mockInvoke.mockResolvedValue({ detail: 'Not found' });

    await expect(fetchFalSchema(KLING_ENDPOINT)).resolves.toBeNull();
  });

  it('remembers a failure so a run does not ask again', async () => {
    mockInvoke.mockRejectedValueOnce(new Error('fal.ai is unreachable'));
    mockInvoke.mockResolvedValue(klingDocument());

    await expect(fetchFalSchema(KLING_ENDPOINT)).resolves.toBeNull();
    await expect(fetchFalSchema(KLING_ENDPOINT)).resolves.toBeNull();
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('asks again after the cache is cleared', async () => {
    mockInvoke.mockRejectedValueOnce(new Error('fal.ai is unreachable'));
    mockInvoke.mockResolvedValue(klingDocument());

    await expect(fetchFalSchema(KLING_ENDPOINT)).resolves.toBeNull();
    clearFalSchemaCache();
    const schema = await fetchFalSchema(KLING_ENDPOINT);

    expect(schema?.modelId).toBe(KLING_ENDPOINT);
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });
});
