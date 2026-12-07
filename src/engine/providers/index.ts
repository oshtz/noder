/**
 * Runs a prepared request on its provider.
 */

import { invoke } from '@tauri-apps/api/core';
import { getApiKey } from '../../api/settings';
import { useSettingsStore } from '../../stores/useSettingsStore';
import { RunCancelledError, throwIfAborted } from '../errors';
import { extractFalOutputValues, extractOutputValues } from '../outputs';
import type { PreparedRequest, ProviderId, ProviderResult, RunHooks } from '../types';
import { runFalRequest } from './fal';
import { openRouterChat } from './openrouter';
import { DEFAULT_TIMEOUT_MS, runReplicatePrediction } from './replicate';
import { PROVIDER_LABELS } from './resolve';

/** Provider names as the Rust `llm_chat_completion` command knows them. */
const BACKEND_CHAT_PROVIDER: Partial<Record<ProviderId, string>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'gemini',
  ollama: 'ollama',
  lmstudio: 'lmstudio',
};

interface LlmChatResponse {
  text: string;
  model?: string | null;
  finishReason?: string | null;
}

/** Reject as soon as the signal aborts, even if the underlying call cannot be cancelled. */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new RunCancelledError());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

export async function runPreparedRequest(
  prepared: PreparedRequest,
  hooks: RunHooks = {}
): Promise<ProviderResult> {
  throwIfAborted(hooks.signal);

  if (prepared.mode === 'prediction') {
    if (prepared.provider === 'fal') {
      const { id, result } = await runFalRequest(
        prepared.model,
        prepared.input,
        prepared.outputType,
        hooks
      );
      return { id, values: extractFalOutputValues(result, prepared.outputType) };
    }

    const { id, output } = await runReplicatePrediction(
      prepared.model,
      prepared.input,
      prepared.outputType,
      hooks
    );
    return { id, values: extractOutputValues(output, prepared.outputType) };
  }

  const timeoutMs = hooks.timeoutMs ?? DEFAULT_TIMEOUT_MS[prepared.outputType];

  if (prepared.provider === 'openrouter') {
    // The settings store already holds the key the user entered; the backend
    // is only asked when the store has not been loaded yet.
    const apiKey =
      useSettingsStore.getState().openRouterApiKey ||
      (await getApiKey('openrouter').catch(() => null));
    if (!apiKey) {
      throw new Error('OpenRouter API key not configured. Please add it in Settings.');
    }
    const values = await openRouterChat({
      apiKey,
      model: prepared.model,
      chat: prepared.chat,
      outputType: prepared.outputType,
      signal: hooks.signal,
      timeoutMs,
      onPartialText: hooks.onPartialText,
    });
    return { values };
  }

  const backendProvider = BACKEND_CHAT_PROVIDER[prepared.provider];
  if (!backendProvider || prepared.outputType !== 'text') {
    throw new Error(
      `${PROVIDER_LABELS[prepared.provider]} cannot run this kind of node. Pick a different model.`
    );
  }

  const response = await raceWithAbort(
    invoke<LlmChatResponse>('llm_chat_completion', {
      request: {
        provider: backendProvider,
        model: prepared.model,
        messages: prepared.chat.messages,
        system: prepared.chat.system || null,
        temperature: prepared.chat.temperature ?? null,
        maxTokens: prepared.chat.maxTokens ?? null,
      },
    }),
    hooks.signal
  );

  return { values: [response?.text ?? ''] };
}

export { resolveProvider, toProviderModel, PROVIDER_LABELS } from './resolve';
export { DEFAULT_TIMEOUT_MS } from './replicate';
