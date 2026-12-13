/**
 * Turns a generation node plus its resolved inputs into a provider request.
 *
 * Preparing is separate from running so the request can be hashed first: if
 * a node already holds the output of an identical request, the run can reuse
 * it instead of paying for it again.
 */

import {
  fetchModelSchema,
  buildReplicateInput,
  getInputMapping,
  type NormalizedSchema,
} from '../utils/replicateSchemaCache';
import { fetchFalSchema } from '../utils/falSchema';
import { useSettingsStore } from '../stores/useSettingsStore';
import { logger } from '../utils/logger';
import { replaceChipPlaceholders } from '../utils/chips';
import { prepareComfyRequest } from './comfyGraph';
import { getProviderAvailability } from './providers/availability';
import { PROVIDER_LABELS, resolveProvider, toProviderModel } from './providers/resolve';
import {
  END_FRAME_HANDLE,
  FALLBACK_ROLE_FIELDS,
  REFERENCE_HANDLE,
  ROLE_HANDLE_IDS,
  ROLE_LABELS,
  START_FRAME_HANDLE,
  TooManyImagesError,
  UnsupportedRoleError,
  hasRoleInputs,
  type RoleInputs,
} from './roles';
import {
  applyElementsToPrompt,
  type ElementReference,
  type NodeInputItem,
  type NodeInputs,
} from './values';
import type {
  ChatContentPart,
  GenerationKind,
  OutputDataType,
  PreparedRequest,
  ProviderId,
} from './types';

// =============================================================================
// Types
// =============================================================================

export type { NodeInputItem, NodeInputs } from './values';

export type GenerationNodeData = Record<string, unknown> & {
  title?: string;
  prompt?: string;
  model?: string;
  provider?: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  negativePrompt?: string;
  width?: number;
  height?: number;
  numOutputs?: number;
  imageUrl?: string;
  videoUrl?: string;
  scale?: number;
  duration?: number;
  fps?: number;
  seed?: number;
};

export interface GenerationNode {
  id: string;
  type: string;
  data: GenerationNodeData;
}

export interface CollectedInputs {
  text: string[];
  image: string[];
  video: string[];
  audio: string[];
}

interface InputMappingEntry {
  role?: string;
  isArray?: boolean;
}

interface InputMapping {
  image: InputMappingEntry[];
  video: InputMappingEntry[];
  audio: InputMappingEntry[];
}

export const GENERATION_NODE_TYPES = new Set<string>([
  'text',
  'image',
  'comfyui',
  'upscaler',
  'video',
  'audio',
]);

const NODE_LABELS: Record<GenerationKind, string> = {
  text: 'Text',
  image: 'Image Generation',
  comfyui: 'ComfyUI',
  upscaler: 'Upscaler',
  video: 'Video',
  audio: 'Audio Generation',
};

const OUTPUT_TYPES: Record<GenerationKind, OutputDataType> = {
  text: 'text',
  image: 'image',
  comfyui: 'image',
  upscaler: 'image',
  video: 'video',
  audio: 'audio',
};

const FALLBACK_MODELS: Record<GenerationKind, string> = {
  text: 'openai/gpt-4o-mini',
  image: 'black-forest-labs/flux-2-klein-4b',
  comfyui: 'ComfyUI workflow',
  upscaler: 'recraft-ai/recraft-crisp-upscale',
  video: 'lightricks/ltx-2-fast',
  audio: 'google/lyria-2',
};

// =============================================================================
// Input helpers
// =============================================================================

function toInputString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

function forEachInput(
  inputs: NodeInputs,
  visit: (item: NodeInputItem, handleId: string) => void
): void {
  Object.entries(inputs).forEach(([handleId, entry]) => {
    if (Array.isArray(entry)) entry.forEach((item) => item && visit(item, handleId));
    else if (entry) visit(entry, handleId);
  });
}

const isElementItem = (item: NodeInputItem): boolean => item.type === 'element';

/**
 * Group connected inputs by data type. Chip inputs are left out: they only
 * fill `__CHIP__` placeholders.
 *
 * With `portable`, values that only one provider can read (a Replicate file
 * URL) are swapped for a form any provider can fetch.
 */
export function collectInputsByType(
  inputs: NodeInputs,
  options: { portable?: boolean } = {}
): CollectedInputs {
  const collected: CollectedInputs = { text: [], image: [], video: [], audio: [] };

  forEachInput(inputs, (item, handleId) => {
    if (item.isChip) return;
    // Role ports and elements are collected by collectRoleInputs.
    if (ROLE_HANDLE_IDS.has(handleId) || isElementItem(item)) return;
    const inputType = item.type as keyof CollectedInputs | undefined;
    if (!inputType || !Object.prototype.hasOwnProperty.call(collected, inputType)) return;
    const value =
      options.portable && item.portableValue !== undefined && item.portableValue !== null
        ? item.portableValue
        : item.value;
    const text = toInputString(value);
    // A media node with no file yet has nothing to send.
    if (inputType !== 'text' && !text.trim()) return;
    collected[inputType].push(text);
  });

  return collected;
}

/**
 * Images connected for a purpose (start frame, end frame, reference) and the
 * elements (named characters, products, styles) connected anywhere.
 */
export function collectRoleInputs(
  inputs: NodeInputs,
  options: { portable?: boolean } = {}
): { roles: RoleInputs; elements: ElementReference[] } {
  const roles: RoleInputs = { references: [], optionalReferences: [] };
  const optional = roles.optionalReferences as string[];
  const elements: ElementReference[] = [];
  const read = (value: unknown, portableValue: unknown): string =>
    toInputString(
      options.portable && portableValue !== undefined && portableValue !== null
        ? portableValue
        : value
    );

  forEachInput(inputs, (item, handleId) => {
    if (item.isChip) return;

    if (isElementItem(item)) {
      elements.push({
        name: toInputString(item.name),
        description: toInputString(item.description ?? item.value),
      });
      (item.images || []).forEach((image) => {
        const url = read(image.value, image.portableValue);
        if (url) optional.push(url);
      });
      return;
    }

    if (!ROLE_HANDLE_IDS.has(handleId) || item.type !== 'image') return;
    const url = read(item.value, item.portableValue);
    if (!url) return;
    if (handleId === START_FRAME_HANDLE) roles.startFrame = roles.startFrame || url;
    else if (handleId === END_FRAME_HANDLE) roles.endFrame = roles.endFrame || url;
    else if (handleId === REFERENCE_HANDLE) roles.references.push(url);
  });

  return { roles, elements };
}

/** Map of chipId -> content for every chip connected to the node. */
export function collectChipValues(inputs: NodeInputs): Record<string, string> {
  const chipValues: Record<string, string> = {};
  forEachInput(inputs, (item) => {
    if (item.isChip && item.chipId) {
      chipValues[item.chipId] = toInputString(item.value);
    }
  });
  return chipValues;
}

function validateConnectedInputs(
  schema: NormalizedSchema,
  connectedInputs: CollectedInputs,
  nodeLabel: string,
  modelId: string
): void {
  const mapping = getInputMapping(schema) as InputMapping;
  const unsupported: string[] = [];

  // style_reference and img2img fields are supported (inpainting is not).
  const usableImageFields = mapping.image.filter(
    (f) => f.role === 'style_reference' || f.role === 'img2img'
  );

  if (connectedInputs.image.length && usableImageFields.length === 0) {
    const hasPrimaryOnly = mapping.image.some((f) => f.role === 'primary');
    if (hasPrimaryOnly) {
      logger.warn(
        `[Engine] Image connected to model "${modelId}" but the model only supports inpainting. Image will be ignored.`
      );
    } else {
      unsupported.push('image');
    }
  }
  if (connectedInputs.video.length && mapping.video.length === 0) unsupported.push('video');
  if (connectedInputs.audio.length && mapping.audio.length === 0) unsupported.push('audio');

  if (unsupported.length) {
    throw new Error(
      `${nodeLabel}: model "${modelId}" does not accept ${unsupported.join(', ')} inputs.`
    );
  }

  const checkSingleInput = (type: keyof CollectedInputs, entries: InputMappingEntry[]): void => {
    const count = connectedInputs[type].length;
    if (!count || !entries.length) return;
    if (!entries.some((entry) => entry.isArray) && count > 1) {
      throw new Error(
        `${nodeLabel}: model "${modelId}" accepts a single ${type} input, but ${count} are connected.`
      );
    }
  };

  checkSingleInput('image', usableImageFields);
  checkSingleInput('video', mapping.video);
  checkSingleInput('audio', mapping.audio);
}

// =============================================================================
// Provider-specific input builders
// =============================================================================

function getDefaultModel(kind: GenerationKind): string {
  const settings = useSettingsStore.getState();
  const fromSettings: Record<GenerationKind, string | undefined> = {
    text: settings.defaultTextModel,
    image: settings.defaultImageModel,
    comfyui: undefined,
    upscaler: settings.defaultUpscalerModel,
    video: settings.defaultVideoModel,
    audio: settings.defaultAudioModel,
  };
  return fromSettings[kind] || FALLBACK_MODELS[kind];
}

/** fal.ai has no shared input schema; these are its common field names. */
function buildFalInput(
  kind: GenerationKind,
  data: GenerationNodeData,
  connected: CollectedInputs,
  prompt: string,
  negativePrompt: string,
  roles: RoleInputs
): Record<string, unknown> {
  const input: Record<string, unknown> = {};

  if (prompt.trim()) input.prompt = prompt;
  if (negativePrompt.trim()) input.negative_prompt = negativePrompt;

  if (connected.image.length > 0) {
    input.image_url = connected.image[0];
    if (connected.image.length > 1) input.image_urls = connected.image;
  }
  const names = FALLBACK_ROLE_FIELDS.fal;
  if (roles.startFrame) input[names.startFrame] = roles.startFrame;
  if (roles.endFrame) input[names.endFrame] = roles.endFrame;
  // Element images are sent where the common field names have a place for them.
  const references =
    kind === 'image'
      ? [...roles.references, ...(roles.optionalReferences || [])]
      : roles.references;
  if (references.length > 0) {
    // Image models take everything in one list; video models keep references apart.
    if (kind === 'image') {
      input.image_urls = [...connected.image, ...references];
      input.image_url = input.image_url || references[0];
    } else {
      input[names.reference] = references;
    }
  }
  if (connected.video.length > 0) input.video_url = connected.video[0];
  if (connected.audio.length > 0) input.audio_url = connected.audio[0];

  if (kind === 'image') {
    if (typeof data.numOutputs === 'number' && data.numOutputs > 1) {
      input.num_images = data.numOutputs;
    }
    if (data.width && data.height) {
      input.image_size = { width: data.width, height: data.height };
    }
  }
  if (kind === 'upscaler' && data.scale) input.scale = data.scale;
  if ((kind === 'video' || kind === 'audio') && data.duration) input.duration = data.duration;
  if (typeof data.seed === 'number') input.seed = data.seed;

  return input;
}

async function tryFetchSchema(model: string): Promise<NormalizedSchema | null> {
  try {
    return (await fetchModelSchema(model)) || null;
  } catch (error) {
    logger.warn(`[Engine] Schema fetch failed for ${model}, using basic inputs:`, error);
    return null;
  }
}

/** fal.ai settings that need a different shape than the node stores. */
function applyFalSpecifics(
  input: Record<string, unknown>,
  schema: NormalizedSchema,
  data: GenerationNodeData
): void {
  if (schema.inputs.image_size && data.width && data.height) {
    input.image_size = { width: data.width, height: data.height };
  }
  // Speech models return hex data unless asked for a file.
  const formats = schema.inputs.output_format?.enum;
  if (Array.isArray(formats) && formats.includes('url') && formats.includes('hex')) {
    input.output_format = 'url';
  }
}

const AUDIO_INPUT_ERROR = 'Audio Generation: image and video inputs are not supported.';

/** Run a schema-driven builder, turning "no such input" into a readable error. */
function withRoleErrors<T>(label: string, model: string, build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof UnsupportedRoleError) {
      throw new Error(
        `${label}: model "${model}" has no input for ${ROLE_LABELS[error.role]}. Disconnect it or pick another model.`
      );
    }
    if (error instanceof TooManyImagesError) {
      throw new Error(
        `${label}: model "${model}" accepts a single image input, but ${error.count} are connected.`
      );
    }
    throw error;
  }
}

// =============================================================================
// Prepare
// =============================================================================

export function isGenerationNode(node: { type?: string }): boolean {
  return !!node.type && GENERATION_NODE_TYPES.has(node.type);
}

export function getOutputDataType(kind: GenerationKind): OutputDataType {
  return OUTPUT_TYPES[kind];
}

/**
 * Build the provider request for a generation node. Throws a readable error
 * when the node cannot run (no prompt, unsupported inputs, ...).
 */
/** The provider a generation node runs on, and the model id it was resolved from. */
export function resolveNodeProvider(node: GenerationNode): {
  provider: ProviderId;
  modelId: string;
} {
  const kind = node.type as GenerationKind;
  const data = node.data || {};
  const modelId = (typeof data.model === 'string' && data.model.trim()) || getDefaultModel(kind);
  const provider = resolveProvider({
    model: modelId,
    kind,
    explicit: data.provider,
    available: getProviderAvailability(),
  });
  return { provider, modelId };
}

export async function prepareNodeRequest(
  node: GenerationNode,
  inputs: NodeInputs,
  onMissingSchema?: (model: string) => void
): Promise<PreparedRequest> {
  const kind = node.type as GenerationKind;
  const data = node.data || {};
  const label = NODE_LABELS[kind];
  const outputType = OUTPUT_TYPES[kind];
  const { provider, modelId } = resolveNodeProvider(node);
  const model = toProviderModel(provider, modelId);
  const isReplicate = provider === 'replicate';

  const connected = collectInputsByType(inputs, { portable: !isReplicate });
  const { roles, elements } = collectRoleInputs(inputs, { portable: !isReplicate });
  const chipValues = collectChipValues(inputs);
  connected.text = connected.text.map((text) =>
    applyElementsToPrompt(replaceChipPlaceholders(text, chipValues), elements)
  );

  // Standalone URL fields act as inputs when nothing is connected.
  const fallbackImage = typeof data.imageUrl === 'string' ? data.imageUrl.trim() : '';
  if (
    (kind === 'upscaler' || kind === 'video') &&
    connected.image.length === 0 &&
    !roles.startFrame &&
    fallbackImage
  ) {
    connected.image = [fallbackImage];
  }
  const fallbackVideo = typeof data.videoUrl === 'string' ? data.videoUrl.trim() : '';
  if (kind === 'video' && connected.video.length === 0 && fallbackVideo) {
    connected.video = [fallbackVideo];
  }

  // Images that came in on a video node's general input, before they got a role.
  let generalVideoImages: string[] = [];
  const elementImages = roles.optionalReferences || [];
  if (kind === 'video') {
    // A video model's only image input is its first frame, not a reference.
    roles.ownReferenceField = true;
    // An image on the general input opens the video; any others are references.
    generalVideoImages = connected.image;
    const [first, ...rest] = connected.image;
    if (!roles.startFrame && first) {
      roles.startFrame = first;
      roles.references.push(...rest);
    } else {
      roles.references.push(...connected.image);
      generalVideoImages = [];
    }
    connected.image = [];
  } else if (kind === 'text' || kind === 'upscaler') {
    // These nodes have one kind of image input.
    connected.image.push(...roles.references);
    if (kind === 'text') connected.image.push(...elementImages);
    roles.references = [];
    roles.optionalReferences = [];
  }

  const ownPrompt = applyElementsToPrompt(
    replaceChipPlaceholders(typeof data.prompt === 'string' ? data.prompt : '', chipValues),
    elements
  );
  const prompt = connected.text[0] || ownPrompt;
  const negativePrompt = replaceChipPlaceholders(
    typeof data.negativePrompt === 'string' ? data.negativePrompt : '',
    chipValues
  );
  const hasImageInput = connected.image.length > 0 || hasRoleInputs(roles);

  if (kind === 'comfyui') {
    if (hasImageInput || connected.video.length || connected.audio.length || elements.length) {
      throw new Error(
        'ComfyUI accepts text inputs only. Keep media references in the server workflow.'
      );
    }
    return prepareComfyRequest(
      data,
      model,
      prompt,
      useSettingsStore.getState().comfyuiBaseUrl || ''
    );
  }

  // ---- What each node type needs before it can run --------------------------
  if (kind === 'text') {
    if (connected.video.length > 0) {
      throw new Error('Text: video inputs are not supported for this node.');
    }
    if (!prompt.trim() && connected.audio.length === 0) {
      throw new Error('No prompt provided');
    }
  } else if (kind === 'image') {
    if (connected.video.length > 0 || connected.audio.length > 0) {
      throw new Error('Image Generation: video/audio inputs are not supported for this node.');
    }
    if (!prompt.trim()) throw new Error('No prompt provided');
  } else if (kind === 'upscaler') {
    if (connected.image.length === 0) {
      throw new Error('Upscaler: connect an image or provide an image URL.');
    }
    if (connected.video.length > 0 || connected.audio.length > 0) {
      throw new Error('Upscaler: video/audio inputs are not supported for this node.');
    }
  } else if (kind === 'video') {
    if (!prompt.trim() && !hasImageInput && connected.video.length === 0) {
      throw new Error('Video: provide a prompt or connect a video/image input');
    }
  } else if (kind === 'audio') {
    // Images are allowed when the model takes them (a song written from a
    // picture); that needs the model's inputs, checked below.
    if (connected.video.length > 0) throw new Error(AUDIO_INPUT_ERROR);
    if (!prompt.trim()) throw new Error('No prompt provided');
  }
  const audioImagesNeedSchema = kind === 'audio' && hasImageInput;

  // ---- Chat providers --------------------------------------------------------
  if (!isReplicate && provider !== 'fal') {
    if (kind !== 'text' && kind !== 'image') {
      throw new Error(`${label}: ${PROVIDER_LABELS[provider]} cannot run this node type.`);
    }
    if (connected.audio.length > 0) {
      throw new Error(
        `${label}: audio inputs need a Replicate speech-to-text model, not ${PROVIDER_LABELS[provider]}.`
      );
    }

    const chatImages = [...connected.image, ...roles.references, ...elementImages];
    const content: string | ChatContentPart[] =
      chatImages.length > 0
        ? [
            { type: 'text', text: prompt },
            ...chatImages.map(
              (url): ChatContentPart => ({ type: 'image_url', image_url: { url } })
            ),
          ]
        : prompt;

    return {
      mode: 'chat',
      provider,
      model,
      outputType: kind === 'image' ? 'image' : 'text',
      chat: {
        messages: [{ role: 'user', content }],
        ...(kind === 'text' && typeof data.systemPrompt === 'string' && data.systemPrompt.trim()
          ? { system: data.systemPrompt }
          : {}),
        ...(kind === 'text' && typeof data.temperature === 'number'
          ? { temperature: data.temperature }
          : {}),
        ...(kind === 'text' && typeof data.maxTokens === 'number' && data.maxTokens > 0
          ? { maxTokens: data.maxTokens }
          : {}),
      },
    };
  }

  /**
   * Build the input from a model schema. When the model has no field we
   * recognise as a start frame, an image from the general input is handed to
   * the model's main image input instead, as before named inputs existed. An
   * image on the Start frame port itself is never re-routed.
   */
  const buildFromSchema = (schema: NormalizedSchema): Record<string, unknown> => {
    validateConnectedInputs(schema, connected, label, model);
    try {
      return buildReplicateInput(schema, connected, settings, roles);
    } catch (error) {
      const canFallBack =
        error instanceof UnsupportedRoleError &&
        error.role === 'startFrame' &&
        generalVideoImages.length > 0;
      if (!canFallBack) throw error;
      const general = { ...connected, image: generalVideoImages };
      const others = roles.references.filter((url) => !generalVideoImages.includes(url));
      validateConnectedInputs(schema, general, label, model);
      return buildReplicateInput(schema, general, settings, {
        endFrame: roles.endFrame,
        references: others,
        optionalReferences: roles.optionalReferences,
        ownReferenceField: roles.ownReferenceField,
      });
    }
  };

  // ---- fal.ai ------------------------------------------------------------------
  const settings = {
    ...data,
    // Blank prompts are left out so the model's own defaults apply.
    prompt: ownPrompt.trim() ? ownPrompt : undefined,
    negativePrompt: negativePrompt.trim() ? negativePrompt : undefined,
  };

  if (provider === 'fal') {
    const falSchema = await fetchFalSchema(model);
    let falInput: Record<string, unknown>;
    if (falSchema) {
      falInput = withRoleErrors(label, model, () => buildFromSchema(falSchema));
      applyFalSpecifics(falInput, falSchema, data);
    } else {
      onMissingSchema?.(model);
      // No schema available: send fal.ai's common field names.
      if (audioImagesNeedSchema) throw new Error(AUDIO_INPUT_ERROR);
      falInput = buildFalInput(kind, data, connected, prompt, negativePrompt, roles);
    }
    return { mode: 'prediction', provider: 'fal', model, outputType, input: falInput };
  }

  // ---- Replicate -----------------------------------------------------------------
  let input: Record<string, unknown>;

  if (kind === 'text') {
    if (connected.image.length > 0) {
      const schema = await tryFetchSchema(model);
      if (schema) validateConnectedInputs(schema, connected, label, model);
      else onMissingSchema?.(model);
    }
    input = {};
    if (prompt.trim()) input.prompt = prompt;
    if (connected.image.length > 0) input.image = connected.image[0];
    if (connected.audio.length > 0) input.audio = connected.audio[0];
    if (typeof data.systemPrompt === 'string' && data.systemPrompt.trim()) {
      input.system_prompt = data.systemPrompt;
    }
    if (data.temperature !== undefined) input.temperature = data.temperature;
    if (data.maxTokens) input.max_tokens = data.maxTokens;
  } else {
    const schema = await tryFetchSchema(model);

    if (schema) {
      input = withRoleErrors(label, model, () => buildFromSchema(schema));
    } else {
      onMissingSchema?.(model);
      // No schema available: send the common field names.
      input = {};
      if (prompt.trim()) input.prompt = prompt;
      const names = FALLBACK_ROLE_FIELDS.replicate;
      if (kind === 'audio') {
        if (audioImagesNeedSchema) throw new Error(AUDIO_INPUT_ERROR);
        if (connected.audio.length > 0) {
          throw new Error(
            `Audio Generation: could not read the inputs of "${model}" to place the connected audio.`
          );
        }
        if (data.duration) input.duration = data.duration;
        if (data.temperature !== undefined) input.temperature = data.temperature;
      } else if (kind === 'image') {
        const images = [...connected.image, ...roles.references, ...elementImages];
        if (images.length === 1) input.image = images[0];
        else if (images.length > 1) input.image_input = images;
        if (negativePrompt.trim()) input.negative_prompt = negativePrompt;
        if (data.width) input.width = data.width;
        if (data.height) input.height = data.height;
        if (data.numOutputs) input.num_outputs = data.numOutputs;
      } else if (kind === 'upscaler') {
        input.image = connected.image[0];
        if (data.scale) input.scale = data.scale;
      } else {
        if (connected.video.length > 0) input.video = connected.video[0];
        if (connected.audio.length > 0) input.audio = connected.audio[0];
        if (roles.startFrame) input[names.startFrame] = roles.startFrame;
        if (roles.endFrame) input[names.endFrame] = roles.endFrame;
        if (roles.references.length > 0) input[names.reference] = roles.references;
        if (data.duration) input.duration = data.duration;
        if (data.fps) input.fps = data.fps;
      }
    }
  }

  return { mode: 'prediction', provider: 'replicate', model, outputType, input };
}
