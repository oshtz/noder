/**
 * Replicate Model Schema Cache
 *
 * Fetches and caches model schemas from Replicate API to enable:
 * - Dynamic input/output mapping
 * - Array input support (e.g., multiple images)
 * - Automatic parameter discovery
 */

import { invoke } from '@tauri-apps/api/core';

import { logger } from './logger';
import {
  TooManyImagesError,
  UnsupportedRoleError,
  hasRoleInputs,
  pickRoleField,
  type InputRole,
  type RoleInputs,
} from '../engine/roles';
// OpenAPI Schema Types
interface OpenAPIProperty {
  type?: string;
  format?: string;
  description?: string;
  default?: unknown;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  contentMediaType?: string;
  items?: OpenAPIProperty;
  anyOf?: OpenAPIProperty[];
  oneOf?: OpenAPIProperty[];
  allOf?: Array<OpenAPIProperty | { $ref: string }>;
  $ref?: string;
  'x-order'?: number;
  maxItems?: number;
}

interface OpenAPISchema {
  type?: string;
  format?: string;
  items?: OpenAPIProperty;
  properties?: Record<string, OpenAPIProperty>;
  required?: string[];
}

interface OpenAPIComponents {
  schemas?: {
    Input?: OpenAPISchema;
    Output?: OpenAPISchema;
    [key: string]: OpenAPISchema | undefined;
  };
}

interface OpenAPISpec {
  components?: OpenAPIComponents;
}

// Normalized Schema Types
export interface NormalizedInput {
  type?: string;
  format?: string;
  description?: string;
  default?: unknown;
  enum?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  contentMediaType?: string;
  items?: OpenAPIProperty;
  anyOf?: OpenAPIProperty[];
  oneOf?: OpenAPIProperty[];
  allOf?: Array<OpenAPIProperty | { $ref: string }>;
  required: boolean;
  order: number;
}

export interface NormalizedOutput {
  type?: string;
  format?: string;
  items?: OpenAPIProperty;
}

export interface NormalizedSchema {
  modelId: string;
  inputs: Record<string, NormalizedInput>;
  outputs: NormalizedOutput;
  required: string[];
}

// Input Mapping Types
export interface ImageFieldMapping {
  field: string;
  isArray: boolean;
  maxItems?: number;
  role: 'style_reference' | 'img2img' | 'primary' | 'pending';
}

export interface MaskFieldMapping {
  field: string;
  isArray: boolean;
  maxItems?: number;
}

export interface MediaFieldMapping {
  field: string;
  isArray: boolean;
}

export interface InputMapping {
  text: string[];
  image: ImageFieldMapping[];
  video: MediaFieldMapping[];
  audio: MediaFieldMapping[];
  mask: MaskFieldMapping[];
}

export type OutputType = 'text' | 'image' | 'video' | 'audio' | 'unknown';

// Connected Inputs Type
export interface ConnectedInputs {
  text?: string[];
  image?: string[];
  video?: string[];
  audio?: string[];
  mask?: string[];
}

// Replicate API Response
interface ReplicateModelData {
  latest_version?: {
    openapi_schema?: OpenAPISpec;
  };
}

// In-memory cache for model schemas
const schemaCache = new Map<string, NormalizedSchema>();

/**
 * Fetch model schema from Replicate API
 * @param modelId - Format: "owner/model-name" or "owner/model-name:version"
 * @returns Model schema with input/output definitions
 */
export async function fetchModelSchema(modelId: string): Promise<NormalizedSchema> {
  // Check cache first
  if (schemaCache.has(modelId)) {
    logger.debug(`[SchemaCache] Using cached schema for ${modelId}`);
    return schemaCache.get(modelId) as NormalizedSchema;
  }

  try {
    // Parse model ID (remove version if present)
    const [ownerAndModel] = modelId.split(':');
    const [owner, modelName] = ownerAndModel.split('/');

    if (!owner || !modelName) {
      throw new Error(`Invalid model ID format: ${modelId}`);
    }

    logger.debug(`[SchemaCache] Fetching schema for ${owner}/${modelName}`);

    // Fetch from Replicate API via Tauri command
    const modelData = await invoke<ReplicateModelData>('replicate_get_model', {
      owner,
      modelName,
    });

    // Extract schema from latest version
    const schema = modelData?.latest_version?.openapi_schema;

    if (!schema) {
      throw new Error(`No schema found for model ${modelId}`);
    }

    // Parse and normalize the schema
    const normalizedSchema = normalizeSchema(schema, modelId);

    // Cache it
    schemaCache.set(modelId, normalizedSchema);

    logger.debug(`[SchemaCache] Cached schema for ${modelId}:`, normalizedSchema);

    return normalizedSchema;
  } catch (error) {
    logger.error(`[SchemaCache] Failed to fetch schema for ${modelId}:`, error);
    throw error;
  }
}

/**
 * Normalize Replicate OpenAPI schema to our internal format
 */
export function normalizeSchema(
  openapiSchema: OpenAPISpec,
  modelId: string,
  names: { input?: string; output?: string } = {}
): NormalizedSchema {
  const allSchemas = openapiSchema?.components?.schemas || {};
  const inputSchema = allSchemas[names.input || 'Input'];
  const outputSchema = allSchemas[names.output || 'Output'];

  if (!inputSchema) {
    logger.warn(`[SchemaCache] No input schema found for ${modelId}`);
  }

  // Helper to resolve $ref references
  const resolveRef = (ref: string | undefined): OpenAPISchema | null => {
    if (!ref || typeof ref !== 'string') return null;
    // Format: "#/components/schemas/aspect_ratio"
    const match = ref.match(/^#\/components\/schemas\/(.+)$/);
    if (match && allSchemas[match[1]]) {
      return allSchemas[match[1]] as OpenAPISchema;
    }
    return null;
  };

  // Helper to resolve allOf with $ref
  const resolveAllOf = (rawProp: OpenAPIProperty): OpenAPIProperty => {
    // A property can also point straight at a shared schema.
    const direct = rawProp.$ref ? resolveRef(rawProp.$ref) : null;
    const prop: OpenAPIProperty = direct
      ? { ...(direct as OpenAPIProperty), ...rawProp, $ref: undefined }
      : rawProp;
    if (!prop.allOf || !Array.isArray(prop.allOf)) return prop;

    let resolved: OpenAPIProperty = { ...prop };
    delete resolved.allOf;

    for (const item of prop.allOf) {
      if ('$ref' in item && item.$ref) {
        const refSchema = resolveRef(item.$ref);
        if (refSchema) {
          // Merge referenced schema properties
          resolved = { ...refSchema, ...resolved };
        }
      } else {
        // Merge inline schema
        resolved = { ...(item as OpenAPIProperty), ...resolved };
      }
    }

    return resolved;
  };

  const normalized: NormalizedSchema = {
    modelId,
    inputs: {},
    outputs: {},
    required: inputSchema?.required || [],
  };

  // Parse input properties
  if (inputSchema?.properties) {
    Object.entries(inputSchema.properties).forEach(([key, rawProp]) => {
      // Resolve allOf/$ref if present
      const prop = resolveAllOf(rawProp);

      // Debug: log resolved property for fields that had allOf
      if (rawProp.allOf) {
        logger.debug(`[normalizeSchema] ${key} resolved from allOf:`, {
          type: prop.type,
          enum: prop.enum,
        });
      }

      normalized.inputs[key] = {
        type: prop.type,
        format: prop.format,
        description: prop.description || rawProp.description,
        default: prop.default ?? rawProp.default,
        enum: prop.enum,
        minimum: prop.minimum,
        maximum: prop.maximum,
        minLength: prop.minLength,
        maxLength: prop.maxLength,
        contentMediaType: prop.contentMediaType,
        items: prop.items, // For array types
        anyOf: prop.anyOf,
        oneOf: prop.oneOf,
        allOf: prop.allOf,
        required: normalized.required.includes(key),
        order: (rawProp['x-order'] ?? prop['x-order']) || 999,
      };
    });
  }

  // Parse output schema
  if (outputSchema) {
    normalized.outputs = {
      type: outputSchema.type,
      format: outputSchema.format,
      items: outputSchema.items,
    };
  }

  return normalized;
}

/**
 * Determine which input fields should receive which data types
 * @param schema - Normalized schema
 * @returns Mapping of data types to input field names
 */
const hasUriFormat = (fieldDef: OpenAPIProperty | NormalizedInput | undefined): boolean => {
  const format = fieldDef?.format;
  return format === 'uri' || format === 'data-uri' || format === 'binary' || format === 'base64';
};

/** fal.ai types its file inputs as plain strings named `..._url` / `..._urls`. */
const isUrlFieldName = (lowerName: string): boolean => /(^|_)urls?$/.test(lowerName);

const resolveVariant = (
  fieldDef: NormalizedInput | OpenAPIProperty | undefined
): OpenAPIProperty | NormalizedInput | undefined => {
  if (!fieldDef) return fieldDef;
  if (fieldDef.type) return fieldDef;
  const variants = fieldDef.anyOf || fieldDef.oneOf || fieldDef.allOf;
  if (!Array.isArray(variants)) return fieldDef;
  const resolved = variants.find((variant) => 'type' in variant && variant?.type);
  return resolved ? { ...fieldDef, ...(resolved as OpenAPIProperty) } : fieldDef;
};

export interface FileField {
  field: string;
  isArray: boolean;
}

/** Every input that takes a file (image, video, audio), whatever it is called. */
export function getFileFields(schema: NormalizedSchema): FileField[] {
  const fields: FileField[] = [];
  Object.entries(schema.inputs).forEach(([fieldName, fieldDef]) => {
    const resolved = resolveVariant(fieldDef);
    const lowerName = fieldName.toLowerCase();
    if (lowerName.includes('mask')) return;
    const isArray = resolved?.type === 'array';
    const items = isArray ? resolveVariant(resolved?.items as OpenAPIProperty) : undefined;
    const mediaType = (def: OpenAPIProperty | NormalizedInput | undefined): boolean =>
      typeof def?.contentMediaType === 'string';
    const isFile = isArray
      ? hasUriFormat(items) || mediaType(items) || isUrlFieldName(lowerName)
      : resolved?.type === 'string' &&
        (hasUriFormat(resolved) || mediaType(resolved) || isUrlFieldName(lowerName));
    if (isFile) fields.push({ field: fieldName, isArray });
  });
  return fields;
}

export function getInputMapping(schema: NormalizedSchema): InputMapping {
  const mapping: InputMapping = {
    text: [],
    image: [],
    video: [],
    audio: [],
    mask: [],
  };

  const resolveDefinition = (
    fieldDef: NormalizedInput | OpenAPIProperty | undefined
  ): OpenAPIProperty | NormalizedInput | undefined => {
    if (!fieldDef) return fieldDef;
    if (fieldDef.type) return fieldDef;
    const variants = fieldDef.anyOf || fieldDef.oneOf || fieldDef.allOf;
    if (!Array.isArray(variants)) return fieldDef;
    const resolved = variants.find((variant) => 'type' in variant && variant?.type);
    return resolved ? { ...fieldDef, ...(resolved as OpenAPIProperty) } : fieldDef;
  };

  const isUriLike = (fieldDef: OpenAPIProperty | NormalizedInput | undefined): boolean =>
    hasUriFormat(fieldDef);

  const isMediaType = (
    fieldDef: OpenAPIProperty | NormalizedInput | undefined,
    prefix: string
  ): boolean =>
    typeof fieldDef?.contentMediaType === 'string' && fieldDef.contentMediaType.startsWith(prefix);

  const isMaskFieldName = (name: string): boolean => name.includes('mask');

  const isStyleReferenceFieldName = (name: string): boolean =>
    name.includes('style') || name.includes('reference') || name.includes('ref_');

  const isImageFieldName = (name: string): boolean =>
    name.includes('image') || name.includes('img') || name.includes('photo');

  const isVideoFieldName = (name: string): boolean => name.includes('video');

  const isAudioFieldName = (name: string): boolean => name.includes('audio');

  Object.entries(schema.inputs).forEach(([fieldName, fieldDef]) => {
    const resolved = resolveDefinition(fieldDef);
    const lowerName = fieldName.toLowerCase();
    const isMaskField = isMaskFieldName(lowerName);

    // Text inputs
    if (resolved?.type === 'string' && !resolved.format && !isUrlFieldName(lowerName)) {
      // Common prompt field names
      if (
        fieldName.toLowerCase().includes('prompt') ||
        fieldName.toLowerCase().includes('text') ||
        fieldName.toLowerCase().includes('description')
      ) {
        mapping.text.push(fieldName);
      }
    }

    // Image inputs (URI or array of URIs)
    const resolvedItems =
      resolved?.type === 'array' ? resolveDefinition(resolved.items as OpenAPIProperty) : null;
    if (isMaskField) {
      const maskItems =
        resolved?.type === 'array' ? resolveDefinition(resolved.items as OpenAPIProperty) : null;
      mapping.mask.push({
        field: fieldName,
        isArray: resolved?.type === 'array',
        maxItems:
          (maskItems as OpenAPIProperty)?.maxItems || (resolved as OpenAPIProperty)?.maxItems,
      });
      return;
    }

    const imageByMediaType =
      isMediaType(resolved, 'image/') ||
      (resolved?.type === 'array' && isMediaType(resolvedItems as OpenAPIProperty, 'image/'));
    const imageByName = isImageFieldName(lowerName);
    if (
      imageByMediaType ||
      (imageByName &&
        (isUriLike(resolved) ||
          (resolved?.type === 'array' &&
            (isUriLike(resolvedItems as OpenAPIProperty) || isUrlFieldName(lowerName))) ||
          resolved?.type === 'string'))
    ) {
      // Classify image field role:
      // - 'style_reference': fields for style/reference images
      // - 'img2img': general image-to-image fields (when no mask exists)
      // - 'primary': main image field for inpainting (only when mask field exists)
      const isStyleRef = isStyleReferenceFieldName(lowerName);

      mapping.image.push({
        field: fieldName,
        isArray: resolved?.type === 'array',
        maxItems:
          (resolvedItems as OpenAPIProperty)?.maxItems || (resolved as OpenAPIProperty)?.maxItems,
        role: isStyleRef ? 'style_reference' : 'pending', // Will be resolved after loop
      });
    }

    // Video and audio inputs: one file, or a list of files
    const takesFiles =
      isUriLike(resolved) ||
      isUrlFieldName(lowerName) ||
      (resolved?.type === 'array' && isUriLike(resolvedItems as OpenAPIProperty));
    const byMediaType = (prefix: string): boolean =>
      isMediaType(resolved, prefix) ||
      (resolved?.type === 'array' && isMediaType(resolvedItems as OpenAPIProperty, prefix));

    if (byMediaType('video/') || (takesFiles && isVideoFieldName(lowerName))) {
      mapping.video.push({
        field: fieldName,
        isArray: resolved?.type === 'array',
      });
    }

    if (byMediaType('audio/') || (takesFiles && isAudioFieldName(lowerName))) {
      mapping.audio.push({
        field: fieldName,
        isArray: resolved?.type === 'array',
      });
    }
  });

  // Post-process: resolve 'pending' image field roles based on mask presence
  // If model has mask fields, 'pending' becomes 'primary' (inpainting)
  // If model has no mask fields, 'pending' becomes 'img2img' (general image input)
  const hasMaskFields = mapping.mask.length > 0;
  mapping.image.forEach((entry) => {
    if (entry.role === 'pending') {
      entry.role = hasMaskFields ? 'primary' : 'img2img';
    }
  });

  return mapping;
}

/**
 * Determine output data type from schema
 * @param schema - Normalized schema
 * @returns Output type: 'text', 'image', 'video', 'audio', or 'unknown'
 */
export function getOutputType(schema: NormalizedSchema): OutputType {
  const output = schema.outputs;

  // Array of URIs (common for image/video outputs)
  if (output.type === 'array' && output.items?.format === 'uri') {
    return 'image'; // Default to image, can be refined
  }

  // Single URI
  if (output.format === 'uri') {
    return 'image'; // Default to image
  }

  // String output (text generation)
  if (output.type === 'string') {
    return 'text';
  }

  return 'unknown';
}

/** Node data that describes the node itself, never a model input. */
const NODE_ONLY_KEYS = new Set([
  'model',
  'provider',
  'title',
  'customTitle',
  'metadata',
  'handles',
  'output',
  'outputs',
  'outputKey',
  'outputIsList',
  'outputItemKeys',
  'outputFiles',
  'outputTimes',
  'pendingBatch',
  'pendingJobs',
  'selectedOutputIndex',
  'runProgress',
  'resolvedItems',
  'uploads',
  'lastRunAt',
  'executionOrder',
  'status',
  'error',
]);

/** Node settings stored under a different name than models use. */
const FIELD_ALIASES: Record<string, string> = {
  num_outputs: 'numOutputs',
  num_images: 'numOutputs',
  max_images: 'numOutputs',
};

/**
 * Fit a node setting to the type the model declares. fal.ai, for one, wants
 * durations as strings ("5" or "5s") where the node stores a number.
 */
function coerceToField(rawValue: unknown, fieldDef: NormalizedInput): unknown {
  const resolved = resolveVariant(fieldDef) || fieldDef;
  const wantsNumber = resolved.type === 'integer' || resolved.type === 'number';

  // A number typed into a text box is still a number.
  let value = rawValue;
  if (typeof value === 'string' && value.trim() !== '' && wantsNumber) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) value = parsed;
  }

  if (typeof value === 'number') {
    const options = Array.isArray(resolved.enum) ? resolved.enum.map(String) : null;
    if (options && options.length > 0) {
      const match = [String(value), `${value}s`].find((candidate) => options.includes(candidate));
      if (match !== undefined) return wantsNumber ? value : match;

      // The node's generic setting (say 5 seconds) is not one of the model's
      // choices (say 6, 8, 10): use the closest one instead of failing the run.
      const numeric = options
        .map((option) => ({ option, amount: Number.parseFloat(option) }))
        .filter((entry) => Number.isFinite(entry.amount));
      if (numeric.length > 0) {
        const nearest = numeric.reduce((best, entry) =>
          Math.abs(entry.amount - value) < Math.abs(best.amount - value) ? entry : best
        );
        return wantsNumber ? nearest.amount : nearest.option;
      }
      return value;
    }
    if (wantsNumber) {
      let fitted = value;
      if (typeof resolved.minimum === 'number') fitted = Math.max(fitted, resolved.minimum);
      if (typeof resolved.maximum === 'number') fitted = Math.min(fitted, resolved.maximum);
      return resolved.type === 'integer' ? Math.round(fitted) : fitted;
    }
    if (resolved.type === 'string') return String(value);
  }
  // A choice left over from another model (say a resolution this one does not
  // offer) is dropped, so the model's own default applies.
  if (
    typeof value === 'string' &&
    Array.isArray(resolved.enum) &&
    resolved.enum.length > 0 &&
    !resolved.enum.map(String).includes(value)
  ) {
    return undefined;
  }
  return value;
}

/**
 * Build a model's input from connected node data, using the model's own
 * input schema (Replicate or fal.ai) to decide which field gets what.
 *
 * @param schema - Normalized schema
 * @param connectedInputs - Data from connected nodes { text: [], image: [], etc }
 * @param nodeData - Node's own data/settings
 * @param roles - Images connected for a specific purpose (start frame, ...)
 * @returns Input object ready for the provider
 */
export function buildReplicateInput(
  schema: NormalizedSchema,
  connectedInputs: ConnectedInputs,
  nodeData: Record<string, unknown>,
  roles?: RoleInputs
): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  const mapping = getInputMapping(schema);
  let connectedImages = Array.isArray(connectedInputs.image) ? connectedInputs.image : [];
  const toCamelCase = (value: string): string =>
    value.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
  const getNodeDataValue = (fieldName: string): unknown => {
    const candidates = [fieldName, toCamelCase(fieldName), FIELD_ALIASES[fieldName]];
    for (const key of candidates) {
      if (!key || NODE_ONLY_KEYS.has(key)) continue;
      const value = nodeData[key];
      // A setting left blank is not set: the model's default applies.
      if (value === undefined || value === null) continue;
      if (typeof value === 'string' && value.trim() === '') continue;
      return value;
    }
    return undefined;
  };

  // The model's main prompt field, whatever order the schema lists its fields in.
  const promptField =
    mapping.text.find((field) => field === 'prompt') ||
    mapping.text.find((field) => field.includes('prompt') && !field.includes('negative')) ||
    mapping.text.find((field) => field === 'text') ||
    mapping.text[0];

  // Connected text is the prompt; the node's own prompt is used when nothing is connected.
  if (promptField) {
    if (connectedInputs.text && connectedInputs.text.length > 0) {
      input[promptField] = connectedInputs.text[0];
    } else if (nodeData?.prompt) {
      input[promptField] = nodeData.prompt;
    }
  }

  // Map image inputs - style_reference and img2img fields
  // Primary (inpainting) fields are intentionally skipped - inpainting requires explicit mask handling
  const usableImageFields = mapping.image.filter(
    (f) => f.role === 'style_reference' || f.role === 'img2img'
  );

  // Images connected for a purpose go to the field that serves that purpose.
  const roleFields = new Set<string>();

  /** The model's main image input: where images without a role go. */
  const pickGeneralTarget = (count: number): ImageFieldMapping | undefined => {
    const candidates = usableImageFields.filter((entry) => !roleFields.has(entry.field));
    const general = candidates.filter((entry) => entry.role === 'img2img');
    const pool = general.length > 0 ? general : candidates;
    return (count > 1 ? pool.find((entry) => entry.isArray) : undefined) || pool[0];
  };

  // Element images that share the main image input, as far as it has room.
  let spareImages: string[] = [];
  const optionalReferences = roles?.optionalReferences || [];

  if (roles && (hasRoleInputs(roles) || optionalReferences.length > 0)) {
    // Roles are for images: audio and video inputs are never candidates.
    const otherMedia = new Set(
      [...mapping.video, ...mapping.audio]
        .map((entry) => entry.field)
        .filter((field) => !mapping.image.some((entry) => entry.field === field))
    );
    const files = getFileFields(schema).filter((entry) => !otherMedia.has(entry.field));
    const isArrayField = (field: string): boolean =>
      files.some((entry) => entry.field === field && entry.isArray);
    const fileNames = files.map((entry) => entry.field);
    const assign = (role: InputRole, values: string[]): void => {
      const field = pickRoleField(fileNames, role, roleFields);
      if (!field) throw new UnsupportedRoleError(role);
      roleFields.add(field);
      input[field] = isArrayField(field) ? values : values[0];
    };

    if (roles.startFrame) assign('startFrame', [roles.startFrame]);
    if (roles.endFrame) assign('endFrame', [roles.endFrame]);

    if (roles.references.length > 0 || optionalReferences.length > 0) {
      const referenceField = pickRoleField(fileNames, 'reference', roleFields);
      const generalTarget = pickGeneralTarget(connectedImages.length);
      // One input for everything: the image to edit and its references travel together.
      const sharedWithEdits =
        !!referenceField && connectedImages.length > 0 && generalTarget?.field === referenceField;

      if (referenceField && !sharedWithEdits) {
        roleFields.add(referenceField);
        if (isArrayField(referenceField)) {
          input[referenceField] = [...roles.references, ...optionalReferences];
        } else {
          if (roles.references.length > 1) throw new TooManyImagesError(roles.references.length);
          input[referenceField] = roles.references[0] ?? optionalReferences[0];
        }
      } else if (sharedWithEdits || (!roles.ownReferenceField && generalTarget)) {
        connectedImages = [...connectedImages, ...roles.references];
        spareImages = optionalReferences;
      } else if (roles.references.length > 0) {
        throw new UnsupportedRoleError('reference');
      }
    }
  }

  // Images without a role go to the model's main image input: one field, not
  // every field that happens to take an image.
  if (connectedImages.length > 0 || spareImages.length > 0) {
    const target = pickGeneralTarget(connectedImages.length + spareImages.length);
    if (target?.isArray) {
      input[target.field] = [...connectedImages, ...spareImages];
    } else if (target) {
      if (connectedImages.length > 1) throw new TooManyImagesError(connectedImages.length);
      input[target.field] = connectedImages[0] ?? spareImages[0];
    }
  }

  // Note: mask and primary (inpainting) image fields are intentionally not mapped
  // Inpainting functionality is not yet implemented

  // A connected video or audio clip goes to the model's main input of that
  // kind, not to every field that takes one: a model with "base_video" and
  // "reference_videos" edits the clip; it does not also copy its motion.
  const placeMedia = (fields: MediaFieldMapping[], values: string[] | undefined): void => {
    if (!values || values.length === 0) return;
    const free = fields.filter((entry) => input[entry.field] === undefined);
    const main = free.filter((entry) => !/reference|ref_/i.test(entry.field));
    const pool = main.length > 0 ? main : free;
    const target = (values.length > 1 ? pool.find((entry) => entry.isArray) : undefined) || pool[0];
    if (target) input[target.field] = target.isArray ? values : values[0];
  };
  placeMedia(mapping.video, connectedInputs.video);
  placeMedia(mapping.audio, connectedInputs.audio);

  // Add node's own settings (width, height, etc.)
  Object.entries(schema.inputs).forEach(([fieldName, fieldDef]) => {
    // Skip if already set from connections
    if (input[fieldName] !== undefined) return;

    // Use node data if available
    const nodeValue = getNodeDataValue(fieldName);
    const fitted = nodeValue !== undefined ? coerceToField(nodeValue, fieldDef) : undefined;
    if (fitted !== undefined) {
      input[fieldName] = fitted;
    }
    // Use the model's default, but never send null: a nullable field such as
    // "seed" is left out instead, and the model picks (Replicate rejects null).
    else if (fieldDef.default !== undefined && fieldDef.default !== null) {
      input[fieldName] = fieldDef.default;
    }
  });

  return input;
}

/**
 * Clear schema cache (useful for testing or forcing refresh)
 */
export function clearSchemaCache(): void {
  schemaCache.clear();
  logger.debug('[SchemaCache] Cache cleared');
}

/**
 * Get cached schema without fetching
 */
export function getCachedSchema(modelId: string): NormalizedSchema | undefined {
  return schemaCache.get(modelId);
}
