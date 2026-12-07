/**
 * OpenRouter chat completions for nodes: text (optionally streamed) and
 * image generation through image-capable chat models.
 */

import { RunCancelledError } from '../errors';
import type { ChatMessage, ChatRequest } from '../types';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const RETRYABLE_STATUS = new Set([429, 502, 503]);
const MAX_ATTEMPTS = 3;

export interface OpenRouterChatOptions {
  apiKey: string;
  model: string;
  chat: ChatRequest;
  outputType: 'text' | 'image';
  signal?: AbortSignal;
  timeoutMs: number;
  onPartialText?: (text: string) => void;
}

function buildHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (typeof window !== 'undefined' && window.location?.origin) {
    headers['HTTP-Referer'] = window.location.origin;
    headers['X-Title'] = 'noder';
  }
  return headers;
}

export function buildOpenRouterBody(
  model: string,
  chat: ChatRequest,
  outputType: 'text' | 'image',
  stream: boolean
): Record<string, unknown> {
  const messages: ChatMessage[] = [];
  if (chat.system && chat.system.trim()) {
    messages.push({ role: 'system', content: chat.system });
  }
  messages.push(...chat.messages);

  const body: Record<string, unknown> = { model, messages };
  if (typeof chat.temperature === 'number' && Number.isFinite(chat.temperature)) {
    body.temperature = chat.temperature;
  }
  if (typeof chat.maxTokens === 'number' && chat.maxTokens > 0) {
    body.max_tokens = Math.round(chat.maxTokens);
  }
  if (outputType === 'image') {
    body.modalities = ['image', 'text'];
  }
  if (stream) {
    body.stream = true;
  }
  return body;
}

async function readError(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const data = JSON.parse(text) as { error?: { message?: string; details?: string } };
    const message = data?.error?.message;
    if (message) {
      return `OpenRouter error: ${message}${data.error?.details ? ` (${data.error.details})` : ''}`;
    }
  } catch {
    // Not JSON; fall through.
  }
  return `OpenRouter error: ${response.statusText || `HTTP ${response.status}`}`;
}

/** Pull generated images out of a chat completion message. */
export function extractImagesFromMessage(message: unknown): string[] {
  const record = (message && typeof message === 'object' ? message : {}) as Record<string, unknown>;
  const urls: string[] = [];
  const push = (part: unknown): void => {
    const p = (part && typeof part === 'object' ? part : {}) as Record<string, unknown>;
    const imageUrl = p.image_url as { url?: unknown } | string | undefined;
    const url = typeof imageUrl === 'string' ? imageUrl : imageUrl?.url;
    if (typeof url === 'string' && url) urls.push(url);
  };
  if (Array.isArray(record.images)) record.images.forEach(push);
  if (Array.isArray(record.content)) {
    record.content
      .filter((part) => (part as { type?: string })?.type === 'image_url')
      .forEach(push);
  }
  return urls;
}

function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = part as { type?: string; text?: string };
        return p?.type === 'text' && typeof p.text === 'string' ? p.text : '';
      })
      .join('');
  }
  return '';
}

async function readStream(
  response: Response,
  onPartialText: (text: string) => void
): Promise<string> {
  if (!response.body) throw new Error('OpenRouter error: empty streaming response');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';

  const readLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;

    let json: {
      error?: { message?: string };
      choices?: { delta?: { content?: string } }[];
    };
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    if (json.error) {
      throw new Error(`OpenRouter error: ${json.error.message || 'stream failed'}`);
    }
    const delta = json.choices?.[0]?.delta?.content;
    if (delta) {
      content += delta;
      onPartialText(content);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    lines.forEach(readLine);
  }

  // A stream may end without a final line break.
  buffer += decoder.decode();
  if (buffer) readLine(buffer);

  return content;
}

/**
 * Run one chat completion. Returns the text (one value) or the generated
 * images (one value per image).
 */
export async function openRouterChat({
  apiKey,
  model,
  chat,
  outputType,
  signal,
  timeoutMs,
  onPartialText,
}: OpenRouterChatOptions): Promise<string[]> {
  if (!apiKey) {
    throw new Error('OpenRouter API key not configured. Please add it in Settings.');
  }

  const stream = outputType === 'text' && typeof onPartialText === 'function';
  const body = JSON.stringify(buildOpenRouterBody(model, chat, outputType, stream));

  for (let attempt = 1; ; attempt++) {
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = (): void => controller.abort();
    if (signal?.aborted) throw new RunCancelledError();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: buildHeaders(apiKey),
        body,
        signal: controller.signal,
      });

      if (!response.ok) {
        if (RETRYABLE_STATUS.has(response.status) && attempt < MAX_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
          continue;
        }
        throw new Error(await readError(response));
      }

      if (stream) {
        return [await readStream(response, onPartialText as (text: string) => void)];
      }

      const data = (await response.json()) as {
        error?: { message?: string };
        choices?: { message?: unknown }[];
      };
      if (data?.error) {
        throw new Error(`OpenRouter error: ${data.error.message || 'request failed'}`);
      }
      const message = data?.choices?.[0]?.message;

      if (outputType === 'image') {
        const images = extractImagesFromMessage(message);
        if (images.length === 0) {
          const text = messageText(message).trim();
          throw new Error(
            text
              ? `The model returned text instead of an image: ${text.slice(0, 200)}`
              : 'The model returned no image. Pick a model that can generate images.'
          );
        }
        return images;
      }

      return [messageText(message)];
    } catch (error) {
      if (signal?.aborted) throw new RunCancelledError();
      if (timedOut) {
        throw new Error(`OpenRouter request timed out after ${Math.round(timeoutMs / 1000)}s`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}
