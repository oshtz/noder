import type { GenerationNode } from './prepare';
import { isProviderId, isProviderSupported, SUPPORTED_PROVIDERS } from './providers/resolve';
import type { GenerationKind, PreparedRequest } from './types';

interface Variation {
  type: GenerationKind;
  data: Record<string, unknown>;
  needsMedia: boolean;
}

// Keep only editable generation parameters. Neither a node snapshot nor a raw
// provider request belongs in the gallery (both can contain private files).
const settings = new Set(
  `negativePrompt systemPrompt temperature maxTokens seed numOutputs width height scale
   duration fps aspect_ratio resolution draft output_format output_quality quality guidance
   guidance_scale num_inference_steps steps strength style voice second_voice voice_id speed
   emotion sync_mode num_frames generate_audio safety_tolerance`.split(/\s+/)
);

function pickSettings(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(
      ([key, value]) =>
        settings.has(key) &&
        (typeof value === 'number' ||
          typeof value === 'boolean' ||
          (typeof value === 'string' && !isMedia(value)))
    )
  );
}

function isMedia(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(isMedia);
  return (
    typeof value === 'string' && /^(?:https?:|data:|blob:|file:|\/|[a-z]:[\\/])/i.test(value.trim())
  );
}

export function makeVariation(
  node: GenerationNode,
  request: PreparedRequest
): {
  prompt: string;
  recipe?: string;
} {
  if (request.mode === 'comfyui') return { prompt: request.prompt };
  const data = {
    model: (typeof node.data.model === 'string' && node.data.model.trim()) || request.model,
    provider: request.provider,
    ...pickSettings(node.data),
  };
  let prompt = '';
  let needsMedia = false;
  if (request.mode === 'chat') {
    const { messages, system, temperature, maxTokens } = request.chat;
    const content = messages.find((message) => message.role === 'user')?.content;
    prompt =
      typeof content === 'string'
        ? content
        : (content?.find((part) => part.type === 'text')?.text ?? '');
    needsMedia = Array.isArray(content) && content.some((part) => part.type === 'image_url');
    Object.assign(data, pickSettings({ systemPrompt: system, temperature, maxTokens }));
  } else {
    const input = request.input;
    const text =
      input.prompt ??
      input.text ??
      input.description ??
      Object.entries(input).find(
        ([key, value]) => /prompt/i.test(key) && !/negative|system/i.test(key) && !isMedia(value)
      )?.[1];
    if (typeof text === 'string') prompt = text;
    needsMedia =
      node.type === 'upscaler' ||
      Object.values(input).some((value) => value !== text && isMedia(value));
    // Translate provider-specific field names back to the editable node fields.
    const size = input.image_size as { width?: number; height?: number } | undefined;
    Object.assign(
      data,
      pickSettings({
        ...input,
        width: size?.width ?? input.width,
        height: size?.height ?? input.height,
        negativePrompt: input.negative_prompt,
        systemPrompt: input.system_prompt,
        maxTokens: input.max_tokens,
        numOutputs: input.num_outputs ?? input.num_images ?? input.max_images,
      })
    );
  }
  if (/^data:[^,]*;base64,/i.test(prompt.trim())) {
    prompt = '';
    needsMedia = true;
  }
  const recipe = JSON.stringify({ type: node.type, needsMedia, data: { ...data, prompt } });
  return { prompt, recipe };
}

export function readVariation(recipe: string): Variation | null {
  try {
    const { type, data, needsMedia } = JSON.parse(recipe) as Variation;
    if (
      typeof type !== 'string' ||
      type === 'comfyui' ||
      !Object.prototype.hasOwnProperty.call(SUPPORTED_PROVIDERS, type) ||
      !isProviderId(data.provider) ||
      !isProviderSupported(data.provider, type) ||
      typeof data.model !== 'string' ||
      !data.model.trim() ||
      typeof data.prompt !== 'string' ||
      typeof needsMedia !== 'boolean'
    ) {
      return null;
    }
    const { model, provider, prompt } = data;
    return { type, needsMedia, data: { model, provider, prompt, ...pickSettings(data) } };
  } catch {
    return null;
  }
}
