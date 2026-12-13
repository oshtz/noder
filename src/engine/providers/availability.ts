/**
 * Which providers the user has set up (an API key, or a local server URL).
 */

import { useSettingsStore } from '../../stores/useSettingsStore';
import type { ProviderId } from '../types';

export function getProviderAvailability(): Record<ProviderId, boolean> {
  const settings = useSettingsStore.getState();
  return {
    replicate: !!settings.replicateApiKey,
    fal: !!settings.falApiKey,
    openrouter: !!settings.openRouterApiKey,
    openai: !!settings.openaiApiKey,
    anthropic: !!settings.anthropicApiKey,
    google: !!settings.geminiApiKey,
    ollama: !!settings.ollamaBaseUrl,
    comfyui: !!settings.comfyuiBaseUrl?.trim(),
    lmstudio: !!settings.lmStudioBaseUrl,
  };
}
