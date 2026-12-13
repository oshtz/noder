import { z, ZodTypeAny, ZodObject, ZodRawShape } from 'zod';
import { Position } from '@xyflow/react';
import { HANDLE_TYPES } from '../constants/handleTypes';

// ============================================================================
// Type Definitions
// ============================================================================

export type FieldType = 'text' | 'textarea' | 'number' | 'slider' | 'select';
export type RuntimeFieldType = FieldType | 'boolean' | 'media-input' | string;
export type RuntimeValueType = 'string' | 'number' | 'boolean' | 'array' | string;

export interface BaseField {
  key: string;
  label: string;
  type: RuntimeFieldType;
  placeholder?: string;
  default?: unknown;
  help?: string;
  order?: number;
  required?: boolean;
  valueType?: RuntimeValueType;
}

export interface TextField extends BaseField {
  type: 'text' | 'textarea';
  rows?: number;
  default?: string;
}

export interface NumberField extends BaseField {
  type: 'number' | 'slider';
  min?: number;
  max?: number;
  step?: number;
  default?: number;
}

export interface SelectField extends BaseField {
  type: 'select';
  options: string[];
  default?: string;
}

export type Field = TextField | NumberField | SelectField;
export interface RuntimeField extends BaseField {
  type: RuntimeFieldType;
  mediaType?: string;
  isArray?: boolean;
  role?: string;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
}

export type SchemaField = Field | RuntimeField;

export type HandleType = 'source' | 'target';

export interface Handle {
  id: string;
  type: HandleType;
  position: Position;
  dataType: string;
  style?: React.CSSProperties;
  /** Shown next to the port when a node has several inputs. */
  label?: string;
}

export type NodeType =
  | 'text'
  | 'image'
  | 'comfyui'
  | 'upscaler'
  | 'video'
  | 'audio'
  | 'chip'
  | 'media'
  | 'list'
  | 'element'
  | 'extract-frame'
  | 'join-clips'
  | 'add-audio'
  | 'trim-clip';

export interface NodeDefinition {
  type: NodeType;
  title: string;
  fields: Field[];
  handles: Handle[];
}

export interface BuiltNodeSchema<T extends ZodRawShape = ZodRawShape> extends Omit<
  NodeDefinition,
  'fields'
> {
  fields: SchemaField[];
  zod: ZodObject<T>;
  defaults: Record<string, unknown>;
  allowPassthrough?: boolean;
}

export type NodeSchemaDefinition = BuiltNodeSchema;
export type NodeSchema = NodeSchemaDefinition;

// ============================================================================
// Schema Building Functions
// ============================================================================

const toZodField = (field: Field): ZodTypeAny => {
  switch (field.type) {
    case 'number':
    case 'slider': {
      const numField = field as NumberField;
      const fallback =
        typeof numField.default === 'number'
          ? numField.default
          : typeof numField.min === 'number'
            ? numField.min
            : 0;
      // Only a value of the wrong type gets this message; limits keep their own.
      let base = z.number({
        error: (issue) =>
          issue.code === 'invalid_type' ? `${numField.label} must be a number` : undefined,
      });
      if (typeof numField.min === 'number') base = base.min(numField.min);
      if (typeof numField.max === 'number') base = base.max(numField.max);
      return z.preprocess((value) => {
        if (value === '' || value === null || value === undefined) return fallback;
        const num = Number(value);
        return Number.isNaN(num) ? value : num;
      }, base);
    }
    case 'select': {
      const selectField = field as SelectField;
      const options =
        selectField.options && selectField.options.length ? selectField.options : ['option'];
      const baseSchema = z.enum(options as [string, ...string[]]);
      if (selectField.default) {
        return baseSchema.default(selectField.default);
      }
      return baseSchema;
    }
    case 'textarea':
    case 'text':
    default: {
      const textField = field as TextField;
      const baseStringSchema = z.string();
      if (typeof textField.default === 'string') {
        return baseStringSchema.default(textField.default);
      }
      return baseStringSchema.default('');
    }
  }
};

const buildSchema = <T extends NodeDefinition>(
  definition: T
): T & { zod: ZodObject<ZodRawShape>; defaults: Record<string, unknown> } => {
  const shape: Record<string, ZodTypeAny> = {};
  const defaults: Record<string, unknown> = {};

  (definition.fields || []).forEach((field) => {
    shape[field.key] = toZodField(field);

    if (field.default !== undefined) {
      defaults[field.key] = field.default;
      return;
    }

    switch (field.type) {
      case 'number':
      case 'slider': {
        const numField = field as NumberField;
        defaults[field.key] = typeof numField.min === 'number' ? numField.min : 0;
        break;
      }
      case 'select': {
        const selectField = field as SelectField;
        defaults[field.key] =
          selectField.options && selectField.options.length ? selectField.options[0] : 'option';
        break;
      }
      case 'textarea':
      case 'text':
      default:
        defaults[field.key] = '';
        break;
    }
  });

  // A loose object keeps unknown fields (like aspect_ratio from dynamic model schemas).
  const zodSchema = z.looseObject(shape);
  const parsedDefaults = zodSchema.safeParse(defaults);

  return {
    ...definition,
    zod: zodSchema,
    defaults: parsedDefaults.success ? parsedDefaults.data : defaults,
  };
};

// ============================================================================
// Node Definitions
// ============================================================================

const textDefinition = buildSchema({
  type: 'text' as const,
  title: 'Text (LLM)',
  fields: [
    {
      key: 'model',
      label: 'Model',
      type: 'text' as const,
      placeholder: 'openai/gpt-4o-mini',
      default: 'openai/gpt-4o-mini',
      help: 'Model id (e.g., openai/gpt-4o-mini, anthropic/claude-sonnet-4.5, ollama/llama3)',
    },
    {
      key: 'prompt',
      label: 'Prompt',
      type: 'textarea' as const,
      placeholder: 'Enter your prompt here...',
      rows: 4,
      default: '',
    },
    {
      key: 'systemPrompt',
      label: 'System Prompt (optional)',
      type: 'textarea' as const,
      placeholder: 'You are a helpful assistant',
      rows: 2,
      default: '',
    },
    {
      key: 'temperature',
      label: 'Temperature',
      type: 'slider' as const,
      min: 0,
      max: 2,
      step: 0.1,
      default: 0.7,
      help: '0 = deterministic, 2 = creative',
    },
    {
      key: 'maxTokens',
      label: 'Max Tokens',
      type: 'number' as const,
      min: 1,
      max: 4096,
      default: 512,
      help: 'Maximum number of tokens to generate',
    },
    {
      key: 'destinationFolder',
      label: 'Save Location',
      type: 'text' as const,
      placeholder: 'Downloads/noder',
      default: '',
      help: 'Folder to save generated text. Leave empty for default (Downloads/noder)',
    },
  ],
  handles: [
    {
      id: 'in',
      type: 'target' as const,
      position: Position.Left,
      dataType: 'any',
      style: { top: '50%' },
    },
    {
      id: 'out',
      type: 'source' as const,
      position: Position.Right,
      dataType: 'any',
      style: { top: '50%' },
    },
  ],
});

const imageDefinition = buildSchema({
  type: 'image' as const,
  title: 'Image Generation',
  fields: [
    {
      key: 'model',
      label: 'Model',
      type: 'text' as const,
      placeholder: 'black-forest-labs/flux-2-klein-4b',
      default: 'black-forest-labs/flux-2-klein-4b',
      help: 'Model id (e.g., black-forest-labs/flux-2-klein-4b, fal-ai/flux/dev)',
    },
    {
      key: 'prompt',
      label: 'Prompt',
      type: 'textarea' as const,
      placeholder: 'Describe the image to generate...',
      rows: 4,
      default: '',
    },
    {
      key: 'negativePrompt',
      label: 'Negative Prompt (optional)',
      type: 'textarea' as const,
      placeholder: 'What to avoid in the image...',
      rows: 2,
      default: '',
    },
    {
      key: 'width',
      label: 'Width',
      type: 'number' as const,
      min: 256,
      max: 2048,
      default: 1024,
      help: 'Image width in pixels',
    },
    {
      key: 'height',
      label: 'Height',
      type: 'number' as const,
      min: 256,
      max: 2048,
      default: 1024,
      help: 'Image height in pixels',
    },
    {
      key: 'numOutputs',
      label: 'Number of Images',
      type: 'number' as const,
      min: 1,
      max: 4,
      default: 1,
      help: 'Number of images to generate',
    },
    {
      key: 'destinationFolder',
      label: 'Save Location',
      type: 'text' as const,
      placeholder: 'Downloads/noder',
      default: '',
      help: 'Folder to save generated images. Leave empty for default (Downloads/noder)',
    },
  ],
  handles: [
    {
      id: 'in',
      type: 'target' as const,
      position: Position.Left,
      dataType: 'any',
      style: { top: '38%' },
      label: 'Prompt or image',
    },
    {
      // Images that guide the look (a character, a product, a style) rather
      // than being edited.
      id: 'reference',
      type: 'target' as const,
      position: Position.Left,
      dataType: HANDLE_TYPES.IMAGE.dataType,
      style: { top: '62%' },
      label: 'Reference',
    },
    {
      id: 'out',
      type: 'source' as const,
      position: Position.Right,
      dataType: 'any',
      style: { top: '50%' },
    },
  ],
});

const upscalerDefinition = buildSchema({
  type: 'upscaler' as const,
  title: 'Upscaler',
  fields: [
    {
      key: 'model',
      label: 'Model',
      type: 'text' as const,
      placeholder: 'recraft-ai/recraft-crisp-upscale',
      default: 'recraft-ai/recraft-crisp-upscale',
      help: 'Model id (e.g., recraft-ai/recraft-crisp-upscale, nightmareai/real-esrgan)',
    },
    {
      key: 'imageUrl',
      label: 'Image URL (optional)',
      type: 'text' as const,
      placeholder: 'https://... or connect an image input',
      default: '',
      help: 'Optional direct image URL to upscale if no input is connected',
    },
    {
      key: 'prompt',
      label: 'Prompt (optional)',
      type: 'textarea' as const,
      placeholder: 'Optional guidance prompt',
      rows: 2,
      default: '',
    },
    {
      key: 'scale',
      label: 'Scale',
      type: 'number' as const,
      min: 1,
      max: 8,
      default: 4,
      help: 'Upscale factor (model-dependent)',
    },
  ],
  handles: [
    {
      id: 'in',
      type: 'target' as const,
      position: Position.Left,
      dataType: HANDLE_TYPES.IMAGE.dataType,
      style: { top: '50%' },
    },
    {
      id: 'out',
      type: 'source' as const,
      position: Position.Right,
      dataType: HANDLE_TYPES.IMAGE.dataType,
      style: { top: '50%' },
    },
  ],
});

const videoDefinition = buildSchema({
  type: 'video' as const,
  title: 'Video',
  fields: [
    {
      key: 'model',
      label: 'Model',
      type: 'text' as const,
      placeholder: 'lightricks/ltx-2-fast',
      default: 'lightricks/ltx-2-fast',
      help: 'Model id (e.g., lightricks/ltx-2-fast, google/veo-3.1-fast for start and end frames)',
    },
    {
      key: 'prompt',
      label: 'Prompt',
      type: 'textarea' as const,
      placeholder: 'Describe the video to generate...',
      rows: 4,
      default: '',
    },
    {
      key: 'imageUrl',
      label: 'Input Image URL (optional)',
      type: 'text' as const,
      placeholder: 'https://... or connect an image input',
      default: '',
      help: 'Optional start frame for image-to-video models',
    },
    {
      key: 'videoUrl',
      label: 'Input Video URL (optional)',
      type: 'text' as const,
      placeholder: 'https://... or connect a video input',
      default: '',
      help: 'Optional starting video for enhance/upscale models',
    },
    {
      key: 'duration',
      label: 'Duration (seconds)',
      type: 'number' as const,
      min: 1,
      max: 10,
      default: 5,
      help: 'Video duration in seconds (model-dependent)',
    },
    {
      key: 'fps',
      label: 'FPS',
      type: 'number' as const,
      min: 8,
      max: 60,
      default: 24,
      help: 'Frames per second',
    },
    {
      key: 'destinationFolder',
      label: 'Save Location',
      type: 'text' as const,
      placeholder: 'Downloads/noder',
      default: '',
      help: 'Folder to save generated videos. Leave empty for default (Downloads/noder)',
    },
  ],
  handles: [
    {
      id: 'in',
      type: 'target' as const,
      position: Position.Left,
      dataType: 'any', // Accepts text, image, or video - node determines type from connection
      style: { top: '18%' },
      label: 'Prompt or input',
    },
    {
      id: 'start-frame',
      type: 'target' as const,
      position: Position.Left,
      dataType: HANDLE_TYPES.IMAGE.dataType,
      style: { top: '36%' },
      label: 'Start frame',
    },
    {
      id: 'end-frame',
      type: 'target' as const,
      position: Position.Left,
      dataType: HANDLE_TYPES.IMAGE.dataType,
      style: { top: '52%' },
      label: 'End frame',
    },
    {
      id: 'reference',
      type: 'target' as const,
      position: Position.Left,
      dataType: HANDLE_TYPES.IMAGE.dataType,
      style: { top: '68%' },
      label: 'Reference',
    },
    {
      id: 'audio-in',
      type: 'target' as const,
      position: Position.Left,
      dataType: HANDLE_TYPES.AUDIO.dataType,
      style: { top: '84%' },
      label: 'Audio',
    },
    {
      id: 'video-out',
      type: 'source' as const,
      position: Position.Right,
      dataType: HANDLE_TYPES.VIDEO.dataType,
      style: { top: '50%' },
    },
  ],
});

const audioDefinition = buildSchema({
  type: 'audio' as const,
  title: 'Audio',
  fields: [
    {
      key: 'model',
      label: 'Model',
      type: 'text' as const,
      placeholder: 'google/lyria-2',
      default: 'google/lyria-2',
      help: 'Model id (e.g., google/lyria-2, meta/musicgen)',
    },
    {
      key: 'prompt',
      label: 'Prompt',
      type: 'textarea' as const,
      placeholder: 'Describe the audio/music to generate or text to speak...',
      rows: 4,
      default: '',
    },
    {
      key: 'duration',
      label: 'Duration (seconds)',
      type: 'number' as const,
      min: 1,
      max: 30,
      default: 8,
      help: 'Audio duration in seconds (for music generation)',
    },
    {
      key: 'temperature',
      label: 'Temperature',
      type: 'slider' as const,
      min: 0,
      max: 1.5,
      step: 0.1,
      default: 1.0,
      help: 'Creativity level for generation',
    },
    {
      key: 'destinationFolder',
      label: 'Save Location',
      type: 'text' as const,
      placeholder: 'Downloads/noder',
      default: '',
      help: 'Folder to save generated audio. Leave empty for default (Downloads/noder)',
    },
  ],
  handles: [
    {
      id: 'in',
      type: 'target' as const,
      position: Position.Left,
      dataType: 'any',
      style: { top: '50%' },
    },
    {
      id: 'out',
      type: 'source' as const,
      position: Position.Right,
      dataType: 'any',
      style: { top: '50%' },
    },
  ],
});

const chipDefinition = buildSchema({
  type: 'chip' as const,
  title: 'Chip',
  fields: [
    {
      key: 'content',
      label: 'Content',
      type: 'text' as const,
      placeholder: 'e.g. anime, cyberpunk, red',
      default: '',
      help: 'The value that replaces __CHIPID__ in connected prompts',
    },
    {
      key: 'chipId',
      label: 'Chip ID',
      type: 'text' as const,
      placeholder: 'e.g. STYLE, COLOR, CHARACTER',
      default: '',
      help: 'Creates placeholder __CHIPID__ (e.g. chipId="STYLE" creates __STYLE__). Use this placeholder in connected node prompts.',
    },
  ],
  handles: [
    {
      id: 'in',
      type: 'target' as const,
      position: Position.Left,
      dataType: HANDLE_TYPES.TEXT.dataType,
      style: { top: '50%' },
    },
    {
      id: 'out',
      type: 'source' as const,
      position: Position.Right,
      dataType: HANDLE_TYPES.TEXT.dataType,
      style: { top: '50%' },
    },
  ],
});

const mediaDefinition = buildSchema({
  type: 'media' as const,
  title: 'Media',
  fields: [
    {
      key: 'mediaPath',
      label: 'Media Path',
      type: 'text' as const,
      placeholder: 'Path to media file',
      default: '',
      help: 'Path to the uploaded media file',
    },
    {
      key: 'mediaType',
      label: 'Media Type',
      type: 'select' as const,
      options: ['image', 'video', 'audio'],
      default: 'image',
      help: 'Type of media (image, video, or audio)',
    },
    {
      key: 'autoUpload',
      label: 'Auto-upload to Replicate',
      type: 'select' as const,
      options: ['true', 'false'],
      default: 'true',
      help: 'Automatically upload media to Replicate when file changes',
    },
    {
      key: 'objectFit',
      label: 'Image Fit',
      type: 'select' as const,
      options: ['cover', 'contain', 'fill', 'none'],
      default: 'cover',
      help: 'How the image should fit in the container',
    },
    {
      key: 'autoPlay',
      label: 'Auto-play Video/Audio',
      type: 'select' as const,
      options: ['true', 'false'],
      default: 'true',
      help: 'Automatically play video/audio when loaded',
    },
    {
      key: 'loop',
      label: 'Loop Media',
      type: 'select' as const,
      options: ['true', 'false'],
      default: 'true',
      help: 'Loop video/audio playback',
    },
    {
      key: 'showUploadStatus',
      label: 'Show Upload Badge',
      type: 'select' as const,
      options: ['true', 'false'],
      default: 'true',
      help: 'Display upload status indicator on media',
    },
  ],
  handles: [
    {
      id: 'in',
      type: 'target' as const,
      position: Position.Left,
      dataType: 'any',
      style: { top: '50%' },
    },
    {
      id: 'out',
      type: 'source' as const,
      position: Position.Right,
      dataType: HANDLE_TYPES.IMAGE.type,
      style: { top: '50%' },
    },
  ],
});

const destinationField = {
  key: 'destinationFolder',
  label: 'Save Location',
  type: 'text' as const,
  placeholder: 'Downloads/noder',
  default: '',
  help: 'Folder for the result. Leave empty for the default (Downloads/noder)',
};

const mediaIn = (dataType: string, top: string, label?: string, id = 'in'): Handle => ({
  id,
  type: 'target',
  position: Position.Left,
  dataType,
  style: { top },
  ...(label ? { label } : {}),
});

const mediaOut = (dataType: string): Handle => ({
  id: 'out',
  type: 'source',
  position: Position.Right,
  dataType,
  style: { top: '50%' },
});

const comfyDefinition = buildSchema({
  type: 'comfyui' as const,
  title: 'ComfyUI',
  fields: [
    { key: 'model', label: 'Workflow', type: 'text' },
    { key: 'promptField', label: 'Prompt field', type: 'text' },
    { key: 'prompt', label: 'Prompt override', type: 'textarea' },
    { key: 'seedField', label: 'Seed field', type: 'text' },
    { key: 'seed', label: 'Seed override', type: 'text' },
    { key: 'outputId', label: 'Image output', type: 'text' },
  ],
  handles: [mediaIn(HANDLE_TYPES.TEXT.dataType, '50%'), mediaOut(HANDLE_TYPES.IMAGE.dataType)],
});

const listDefinition = buildSchema({
  type: 'list' as const,
  title: 'List',
  fields: [
    {
      key: 'items',
      label: 'Items',
      type: 'textarea' as const,
      placeholder: 'One item per line',
      rows: 6,
      default: '',
      help: 'Used when no text is connected. Nodes after a list run once per item.',
    },
    {
      key: 'mode',
      label: 'Split connected text by',
      type: 'select' as const,
      options: ['auto', 'lines', 'paragraphs', 'json'],
      default: 'auto',
      help: 'auto reads a JSON array, blank-line blocks or one item per line',
    },
    {
      key: 'maxItems',
      label: 'Maximum items',
      type: 'number' as const,
      min: 1,
      max: 24,
      default: 8,
      help: 'Every item is a separate generation: this caps the cost of one run',
    },
    {
      key: 'template',
      label: 'Wrap each item (optional)',
      type: 'text' as const,
      placeholder: 'Cinematic still, {item}, 35mm film',
      default: '',
      help: '{item} is replaced by the item, {index} by its number',
    },
  ],
  handles: [mediaIn(HANDLE_TYPES.TEXT.dataType, '50%'), mediaOut(HANDLE_TYPES.TEXT.dataType)],
});

const elementDefinition = buildSchema({
  type: 'element' as const,
  title: 'Element',
  fields: [
    {
      key: 'name',
      label: 'Name',
      type: 'text' as const,
      placeholder: 'Mara',
      default: '',
      help: 'Write @Name in a prompt to place the element there',
    },
    {
      key: 'description',
      label: 'Description',
      type: 'textarea' as const,
      placeholder: 'A woman in her 30s with short silver hair, green raincoat...',
      rows: 3,
      default: '',
      help: 'Added to every prompt the element is connected to',
    },
  ],
  handles: [mediaIn(HANDLE_TYPES.IMAGE.dataType, '50%'), mediaOut(HANDLE_TYPES.IMAGE.dataType)],
});

const extractFrameDefinition = buildSchema({
  type: 'extract-frame' as const,
  title: 'Extract Frame',
  fields: [
    {
      key: 'position',
      label: 'Frame',
      type: 'select' as const,
      options: ['last', 'first', 'time'],
      default: 'last',
      help: 'The last frame continues a clip into the next one',
    },
    {
      key: 'timeSeconds',
      label: 'Time (seconds)',
      type: 'number' as const,
      min: 0,
      max: 3600,
      step: 0.1,
      default: 0,
      help: 'Used when Frame is "time"',
    },
    destinationField,
  ],
  handles: [mediaIn(HANDLE_TYPES.VIDEO.dataType, '50%'), mediaOut(HANDLE_TYPES.IMAGE.dataType)],
});

const joinClipsDefinition = buildSchema({
  type: 'join-clips' as const,
  title: 'Join Clips',
  fields: [
    destinationField,
    {
      key: 'filename',
      label: 'File name (optional)',
      type: 'text' as const,
      placeholder: 'final-cut.mp4',
      default: '',
    },
  ],
  handles: [mediaIn(HANDLE_TYPES.VIDEO.dataType, '50%'), mediaOut(HANDLE_TYPES.VIDEO.dataType)],
});

const addAudioDefinition = buildSchema({
  type: 'add-audio' as const,
  title: 'Add Audio',
  fields: [
    {
      key: 'mode',
      label: 'Existing sound',
      type: 'select' as const,
      options: ['replace', 'mix'],
      default: 'replace',
      help: "replace drops the clip's own sound; mix keeps it under the new track",
    },
    destinationField,
  ],
  handles: [
    mediaIn(HANDLE_TYPES.VIDEO.dataType, '36%', 'Video'),
    mediaIn(HANDLE_TYPES.AUDIO.dataType, '64%', 'Audio', 'audio-in'),
    mediaOut(HANDLE_TYPES.VIDEO.dataType),
  ],
});

const trimClipDefinition = buildSchema({
  type: 'trim-clip' as const,
  title: 'Trim Clip',
  fields: [
    {
      key: 'startSeconds',
      label: 'Start (seconds)',
      type: 'number' as const,
      min: 0,
      max: 3600,
      step: 0.1,
      default: 0,
    },
    {
      key: 'durationSeconds',
      label: 'Length (seconds)',
      type: 'number' as const,
      min: 0,
      max: 3600,
      step: 0.1,
      default: 0,
      help: '0 keeps everything after the start',
    },
    destinationField,
  ],
  handles: [mediaIn(HANDLE_TYPES.VIDEO.dataType, '50%'), mediaOut(HANDLE_TYPES.VIDEO.dataType)],
});

// ============================================================================
// Exports
// ============================================================================

export const NODE_SCHEMAS: Record<NodeType, BuiltNodeSchema> = {
  [textDefinition.type]: textDefinition,
  [imageDefinition.type]: imageDefinition,
  [comfyDefinition.type]: comfyDefinition,
  [upscalerDefinition.type]: upscalerDefinition,
  [videoDefinition.type]: videoDefinition,
  [audioDefinition.type]: audioDefinition,
  [chipDefinition.type]: chipDefinition,
  [mediaDefinition.type]: mediaDefinition,
  [listDefinition.type]: listDefinition,
  [elementDefinition.type]: elementDefinition,
  [extractFrameDefinition.type]: extractFrameDefinition,
  [joinClipsDefinition.type]: joinClipsDefinition,
  [addAudioDefinition.type]: addAudioDefinition,
  [trimClipDefinition.type]: trimClipDefinition,
};

export const getNodeSchema = (type: NodeType | string): BuiltNodeSchema | undefined =>
  NODE_SCHEMAS[type as NodeType];

export const parseNodeData = <T extends Record<string, unknown>>(
  definition: NodeSchemaDefinition,
  data: T | null | undefined = {} as T
): Record<string, unknown> => {
  const merged: Record<string, unknown> = { ...definition.defaults };
  Object.entries(data || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      merged[key] = value;
    }
  });

  const parsed = definition.zod.safeParse(merged);
  return parsed.success ? parsed.data : definition.defaults;
};
