/**
 * Deciding which provider runs a model.
 *
 * A node can carry an explicit `provider` (set when a model is picked from a
 * provider's list, or from the default-provider setting). Older nodes only
 * have a model id, so the provider is inferred from it.
 */

import type { GenerationKind, ProviderId } from '../types';

export const SUPPORTED_PROVIDERS: Record<GenerationKind, ProviderId[]> = {
  text: ['openrouter', 'openai', 'anthropic', 'google', 'ollama', 'lmstudio', 'replicate'],
  image: ['replicate', 'fal', 'openrouter'],
  video: ['replicate', 'fal'],
  audio: ['replicate', 'fal'],
  comfyui: ['comfyui'],
  upscaler: ['replicate', 'fal'],
};

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  replicate: 'Replicate',
  fal: 'fal.ai',
  openrouter: 'OpenRouter',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google Gemini',
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
  comfyui: 'ComfyUI',
};

/** Model owners that are chat-model vendors on OpenRouter. */
const CHAT_MODEL_OWNERS = new Set([
  'openai',
  'anthropic',
  'google',
  'meta-llama',
  'mistralai',
  'deepseek',
  'qwen',
  'cohere',
  'perplexity',
  'openrouter',
  'x-ai',
]);

/** Owners with a first-party API the app can call directly. */
const DIRECT_PROVIDER_BY_OWNER: Record<string, ProviderId> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
};

/** Which providers have credentials configured. */
export interface ProviderAvailability {
  replicate?: boolean;
  fal?: boolean;
  openrouter?: boolean;
  openai?: boolean;
  anthropic?: boolean;
  google?: boolean;
}

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_LABELS, value);
}

export function isProviderSupported(provider: ProviderId, kind: GenerationKind): boolean {
  return SUPPORTED_PROVIDERS[kind].includes(provider);
}

export interface ResolveProviderArgs {
  model: string;
  kind: GenerationKind;
  /** The node's explicit provider, if it has one. */
  explicit?: unknown;
  available?: ProviderAvailability;
}

export function resolveProvider({
  model,
  kind,
  explicit,
  available = {},
}: ResolveProviderArgs): ProviderId {
  if (kind === 'comfyui') return 'comfyui';
  const owner = (model.split('/')[0] || '').toLowerCase();

  // A model id that names a local runtime or fal is unambiguous.
  if (kind === 'text' && owner === 'ollama') return 'ollama';
  if (kind === 'text' && owner === 'lmstudio') return 'lmstudio';
  if (owner === 'fal-ai' && isProviderSupported('fal', kind)) return 'fal';

  if (isProviderId(explicit) && isProviderSupported(explicit, kind)) {
    return explicit;
  }

  if (kind === 'text' && CHAT_MODEL_OWNERS.has(owner)) {
    if (available.openrouter) return 'openrouter';
    const direct = DIRECT_PROVIDER_BY_OWNER[owner];
    if (direct && available[direct as keyof ProviderAvailability]) return direct;
    if (available.replicate) return 'replicate';
    return 'openrouter';
  }

  return 'replicate';
}

/**
 * Convert the app's `owner/name` model id into what the provider's own API
 * expects.
 */
export function toProviderModel(provider: ProviderId, model: string): string {
  const trimmed = model.trim();
  const stripOwner = (owner: string): string =>
    trimmed.toLowerCase().startsWith(`${owner}/`) ? trimmed.slice(owner.length + 1) : trimmed;

  switch (provider) {
    case 'ollama':
      return stripOwner('ollama');
    case 'lmstudio':
      return stripOwner('lmstudio');
    case 'openai':
      return stripOwner('openai');
    case 'google':
      return stripOwner('google');
    case 'anthropic':
      // OpenRouter-style ids use dots (claude-sonnet-4.5); Anthropic uses dashes.
      return stripOwner('anthropic').replace(/\./g, '-');
    default:
      return trimmed;
  }
}
