/**
 * Shared types for the execution engine.
 *
 * The engine is the single place that turns a node into a provider request
 * and runs it. Workflow runs, single-node runs and node-level "generate" all
 * go through it.
 */

import type { ComfyGraph } from './comfyGraph';

/** Every backend a node can run on. */
export type ProviderId =
  | 'replicate'
  | 'fal'
  | 'openrouter'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'ollama'
  | 'lmstudio'
  | 'comfyui';

/** What a generation node produces. */
export type OutputDataType = 'text' | 'image' | 'video' | 'audio';

/** Node types that call a provider. */
export type GenerationKind = 'text' | 'image' | 'video' | 'audio' | 'upscaler' | 'comfyui';

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContentPart[];
}

export interface ChatRequest {
  messages: ChatMessage[];
  system?: string;
  temperature?: number;
  maxTokens?: number;
}

/** A fully resolved provider request, ready to run (and to hash for caching). */
export type PreparedRequest =
  | {
      mode: 'comfyui';
      provider: 'comfyui';
      model: string;
      outputType: 'image';
      server: string;
      graph: ComfyGraph;
      prompt: string;
      outputId: string;
    }
  | {
      mode: 'chat';
      provider: ProviderId;
      model: string;
      outputType: 'text' | 'image';
      chat: ChatRequest;
    }
  | {
      mode: 'prediction';
      provider: 'replicate' | 'fal';
      model: string;
      outputType: OutputDataType;
      input: Record<string, unknown>;
    };

/** A generation running on a provider's servers. */
export type RemoteJob = { id: string; startedAt: number } & (
  | { provider: 'replicate' }
  | { provider: 'fal'; statusUrl: string; responseUrl: string; cancelUrl: string }
);

export interface RunHooks {
  /** Aborting cancels the in-flight provider request, not just the wait. */
  signal?: AbortSignal;
  /** Called with the text so far while a text response streams in. */
  onPartialText?: (text: string) => void;
  /** Overall time limit; defaults depend on the output type. */
  timeoutMs?: number;
  /** An earlier, identical request to wait for instead of paying for a new one. */
  resume?: RemoteJob;
  /** Called with the job once it is submitted, and with null when it is over. */
  onJob?: (job: RemoteJob | null) => void;
}

export interface ProviderResult {
  /** All outputs: one string for text, one URL or local path per media file. */
  values: string[];
  /** Provider-side id of the request, when there is one. */
  id?: string;
}
