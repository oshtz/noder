import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STOPPED_MESSAGE } from '../errors';
import type { ChatRequest } from '../types';
import {
  buildOpenRouterBody,
  extractImagesFromMessage,
  openRouterChat,
  type OpenRouterChatOptions,
} from './openrouter';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

const mockFetch = vi.fn();

const CHAT: ChatRequest = { messages: [{ role: 'user', content: 'Say hello' }] };

const baseOptions = (overrides: Partial<OpenRouterChatOptions> = {}): OpenRouterChatOptions => ({
  apiKey: 'sk-or-test',
  model: 'openai/gpt-4o-mini',
  chat: CHAT,
  outputType: 'text',
  timeoutMs: 60_000,
  ...overrides,
});

const jsonResponse = (data: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });

const textCompletion = (content: unknown): Response =>
  jsonResponse({ choices: [{ message: { role: 'assistant', content } }] });

/** A streaming response that delivers the given chunks one read at a time. */
const sseResponse = (chunks: string[]): Response => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
};

const delta = (content: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

/** A fetch that never answers and rejects like the real one when its signal aborts. */
const hangingFetch = (_url: string, init: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => {
      const error = new Error('The operation was aborted.');
      error.name = 'AbortError';
      reject(error);
    });
  });

const sentBody = (callIndex = 0): Record<string, any> =>
  JSON.parse(mockFetch.mock.calls[callIndex][1].body as string);

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('buildOpenRouterBody', () => {
  it('sends the model and messages', () => {
    expect(buildOpenRouterBody('openai/gpt-4o-mini', CHAT, 'text', false)).toEqual({
      model: 'openai/gpt-4o-mini',
      messages: [{ role: 'user', content: 'Say hello' }],
    });
  });

  it('puts the system prompt first', () => {
    const body = buildOpenRouterBody(
      'openai/gpt-4o-mini',
      { ...CHAT, system: 'You are terse.' },
      'text',
      false
    );

    expect(body.messages).toEqual([
      { role: 'system', content: 'You are terse.' },
      { role: 'user', content: 'Say hello' },
    ]);
  });

  it('leaves out a blank system prompt', () => {
    const body = buildOpenRouterBody('m', { ...CHAT, system: '   ' }, 'text', false);
    expect(body.messages).toEqual(CHAT.messages);
  });

  it('includes temperature and max_tokens', () => {
    const body = buildOpenRouterBody(
      'm',
      { ...CHAT, temperature: 0.3, maxTokens: 512 },
      'text',
      false
    );

    expect(body.temperature).toBe(0.3);
    expect(body.max_tokens).toBe(512);
  });

  it('keeps a temperature of 0 and rounds max_tokens', () => {
    const body = buildOpenRouterBody(
      'm',
      { ...CHAT, temperature: 0, maxTokens: 99.6 },
      'text',
      false
    );

    expect(body.temperature).toBe(0);
    expect(body.max_tokens).toBe(100);
  });

  it('omits temperature and max_tokens when they are not usable', () => {
    const body = buildOpenRouterBody(
      'm',
      { ...CHAT, temperature: Number.NaN, maxTokens: 0 },
      'text',
      false
    );

    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('max_tokens');
    expect(buildOpenRouterBody('m', { ...CHAT, maxTokens: -5 }, 'text', false)).not.toHaveProperty(
      'max_tokens'
    );
  });

  it('asks for the image modality for image output', () => {
    expect(buildOpenRouterBody('m', CHAT, 'image', false).modalities).toEqual(['image', 'text']);
    expect(buildOpenRouterBody('m', CHAT, 'text', false)).not.toHaveProperty('modalities');
  });

  it('sets stream only when streaming', () => {
    expect(buildOpenRouterBody('m', CHAT, 'text', true).stream).toBe(true);
    expect(buildOpenRouterBody('m', CHAT, 'text', false)).not.toHaveProperty('stream');
  });

  it('passes multi-part content through unchanged', () => {
    const chat: ChatRequest = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          ],
        },
      ],
    };

    expect(buildOpenRouterBody('m', chat, 'text', false).messages).toEqual(chat.messages);
  });
});

describe('extractImagesFromMessage', () => {
  it('reads message.images', () => {
    expect(
      extractImagesFromMessage({
        images: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'image_url', image_url: { url: 'https://example.com/b.png' } },
        ],
      })
    ).toEqual(['data:image/png;base64,AAAA', 'https://example.com/b.png']);
  });

  it('accepts image_url given as a plain string', () => {
    expect(
      extractImagesFromMessage({ images: [{ image_url: 'https://example.com/a.png' }] })
    ).toEqual(['https://example.com/a.png']);
  });

  it('reads image_url parts from array content and ignores text parts', () => {
    expect(
      extractImagesFromMessage({
        content: [
          { type: 'text', text: 'Here you go' },
          { type: 'image_url', image_url: { url: 'https://example.com/c.png' } },
        ],
      })
    ).toEqual(['https://example.com/c.png']);
  });

  it('skips entries without a URL', () => {
    expect(
      extractImagesFromMessage({
        images: [{ image_url: {} }, { image_url: { url: '' } }, null, 'x'],
      })
    ).toEqual([]);
  });

  it('returns nothing for text-only or missing messages', () => {
    expect(extractImagesFromMessage({ content: 'just text' })).toEqual([]);
    expect(extractImagesFromMessage(undefined)).toEqual([]);
    expect(extractImagesFromMessage(null)).toEqual([]);
  });
});

describe('openRouterChat', () => {
  describe('request', () => {
    it('throws without calling the API when there is no key', async () => {
      await expect(openRouterChat(baseOptions({ apiKey: '' }))).rejects.toThrow(
        'OpenRouter API key not configured. Please add it in Settings.'
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('posts to the chat completions endpoint with auth headers', async () => {
      mockFetch.mockResolvedValue(textCompletion('Hello!'));

      await openRouterChat(baseOptions());

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe(OPENROUTER_URL);
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({
        Authorization: 'Bearer sk-or-test',
        'Content-Type': 'application/json',
        'HTTP-Referer': window.location.origin,
        'X-Title': 'noder',
      });
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it('sends temperature, max_tokens and the system prompt in the body', async () => {
      mockFetch.mockResolvedValue(textCompletion('Hello!'));

      await openRouterChat(
        baseOptions({
          chat: { ...CHAT, system: 'Be brief.', temperature: 0.2, maxTokens: 256 },
        })
      );

      expect(sentBody()).toEqual({
        model: 'openai/gpt-4o-mini',
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'Say hello' },
        ],
        temperature: 0.2,
        max_tokens: 256,
      });
    });
  });

  describe('text responses', () => {
    it('returns the message text as a single value', async () => {
      mockFetch.mockResolvedValue(textCompletion('Hello!'));

      await expect(openRouterChat(baseOptions())).resolves.toEqual(['Hello!']);
      expect(sentBody()).not.toHaveProperty('stream');
    });

    it('joins the text parts of array content', async () => {
      mockFetch.mockResolvedValue(
        textCompletion([
          { type: 'text', text: 'Hello' },
          { type: 'image_url', image_url: { url: 'https://example.com/x.png' } },
          { type: 'text', text: ' world' },
        ])
      );

      await expect(openRouterChat(baseOptions())).resolves.toEqual(['Hello world']);
    });

    it('returns an empty string when the response has no message', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ choices: [] }));

      await expect(openRouterChat(baseOptions())).resolves.toEqual(['']);
    });

    it('throws an error reported inside a 200 response', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ error: { message: 'Model overloaded' } }));

      await expect(openRouterChat(baseOptions())).rejects.toThrow(
        'OpenRouter error: Model overloaded'
      );
    });

    it('uses a generic message for an error without text', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ error: {} }));

      await expect(openRouterChat(baseOptions())).rejects.toThrow(
        'OpenRouter error: request failed'
      );
    });
  });

  describe('streaming', () => {
    it('streams when onPartialText is given and reports the text so far', async () => {
      mockFetch.mockResolvedValue(
        sseResponse([delta('Hel'), delta('lo'), delta(' world'), 'data: [DONE]\n\n'])
      );
      const onPartialText = vi.fn();

      const values = await openRouterChat(baseOptions({ onPartialText }));

      expect(sentBody().stream).toBe(true);
      expect(onPartialText.mock.calls.map(([text]) => text)).toEqual([
        'Hel',
        'Hello',
        'Hello world',
      ]);
      expect(values).toEqual(['Hello world']);
    });

    it('handles events split across network chunks', async () => {
      const event = delta('Hello');
      mockFetch.mockResolvedValue(
        sseResponse([event.slice(0, 20), event.slice(20), delta(' there'), 'data: [DONE]\n\n'])
      );
      const onPartialText = vi.fn();

      const values = await openRouterChat(baseOptions({ onPartialText }));

      expect(onPartialText.mock.calls.map(([text]) => text)).toEqual(['Hello', 'Hello there']);
      expect(values).toEqual(['Hello there']);
    });

    it('reads a last event that has no trailing line break', async () => {
      mockFetch.mockResolvedValue(sseResponse([delta('Hello'), delta(' world').trimEnd()]));
      const onPartialText = vi.fn();

      const values = await openRouterChat(baseOptions({ onPartialText }));

      expect(values).toEqual(['Hello world']);
      expect(onPartialText).toHaveBeenLastCalledWith('Hello world');
    });

    it('handles several events in one chunk', async () => {
      mockFetch.mockResolvedValue(sseResponse([`${delta('a')}${delta('b')}${delta('c')}`]));
      const onPartialText = vi.fn();

      await expect(openRouterChat(baseOptions({ onPartialText }))).resolves.toEqual(['abc']);
      expect(onPartialText).toHaveBeenCalledTimes(3);
    });

    it('ignores comments, empty deltas and malformed JSON', async () => {
      mockFetch.mockResolvedValue(
        sseResponse([
          ': OPENROUTER PROCESSING\n\n',
          'data: {not json}\n\n',
          `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] })}\n\n`,
          delta(''),
          'event: ping\n\n',
          delta('ok'),
          'data: [DONE]\n\n',
        ])
      );
      const onPartialText = vi.fn();

      await expect(openRouterChat(baseOptions({ onPartialText }))).resolves.toEqual(['ok']);
      expect(onPartialText).toHaveBeenCalledTimes(1);
      expect(onPartialText).toHaveBeenCalledWith('ok');
    });

    it('accepts CRLF line endings and data: without a space', async () => {
      mockFetch.mockResolvedValue(
        sseResponse([
          `data:${JSON.stringify({ choices: [{ delta: { content: 'x' } }] })}\r\n\r\n`,
          'data: [DONE]\r\n\r\n',
        ])
      );

      await expect(openRouterChat(baseOptions({ onPartialText: vi.fn() }))).resolves.toEqual(['x']);
    });

    it('throws an error sent in the stream', async () => {
      mockFetch.mockResolvedValue(
        sseResponse([
          delta('partial'),
          `data: ${JSON.stringify({ error: { message: 'Rate limit exceeded' } })}\n\n`,
        ])
      );

      await expect(openRouterChat(baseOptions({ onPartialText: vi.fn() }))).rejects.toThrow(
        'OpenRouter error: Rate limit exceeded'
      );
    });

    it('throws when the streaming response has no body', async () => {
      mockFetch.mockResolvedValue({ ok: true, status: 200, body: null });

      await expect(openRouterChat(baseOptions({ onPartialText: vi.fn() }))).rejects.toThrow(
        'OpenRouter error: empty streaming response'
      );
    });

    it('does not stream without onPartialText', async () => {
      mockFetch.mockResolvedValue(textCompletion('whole answer'));

      await expect(openRouterChat(baseOptions())).resolves.toEqual(['whole answer']);
      expect(sentBody()).not.toHaveProperty('stream');
    });
  });

  describe('image output', () => {
    it('requests the image modality and returns one value per image', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Here is your image.',
                images: [
                  { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
                  { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
                ],
              },
            },
          ],
        })
      );

      const values = await openRouterChat(
        baseOptions({ model: 'google/gemini-2.5-flash-image', outputType: 'image' })
      );

      expect(values).toEqual(['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB']);
      expect(sentBody().modalities).toEqual(['image', 'text']);
    });

    it('never streams image requests, even with onPartialText', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({
          choices: [{ message: { images: [{ image_url: { url: 'https://example.com/a.png' } }] } }],
        })
      );
      const onPartialText = vi.fn();

      const values = await openRouterChat(baseOptions({ outputType: 'image', onPartialText }));

      expect(values).toEqual(['https://example.com/a.png']);
      expect(sentBody()).not.toHaveProperty('stream');
      expect(onPartialText).not.toHaveBeenCalled();
    });

    it('explains when the model answered with text instead of an image', async () => {
      mockFetch.mockResolvedValue(textCompletion('I cannot draw that.'));

      await expect(openRouterChat(baseOptions({ outputType: 'image' }))).rejects.toThrow(
        'The model returned text instead of an image: I cannot draw that.'
      );
    });

    it('truncates long text in that explanation to 200 characters', async () => {
      mockFetch.mockResolvedValue(textCompletion('x'.repeat(500)));

      const error = await openRouterChat(baseOptions({ outputType: 'image' })).catch(
        (caught: Error) => caught
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        `The model returned text instead of an image: ${'x'.repeat(200)}`
      );
    });

    it('explains when the model returned nothing at all', async () => {
      mockFetch.mockResolvedValue(textCompletion(''));

      await expect(openRouterChat(baseOptions({ outputType: 'image' }))).rejects.toThrow(
        'The model returned no image. Pick a model that can generate images.'
      );
    });
  });

  describe('HTTP errors', () => {
    it('reports the API error message and details', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(
          { error: { message: 'Invalid model', details: 'model not found' } },
          { status: 400 }
        )
      );

      await expect(openRouterChat(baseOptions())).rejects.toThrow(
        'OpenRouter error: Invalid model (model not found)'
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('reports the API error message without details', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ error: { message: 'No auth credentials found' } }, { status: 401 })
      );

      await expect(openRouterChat(baseOptions())).rejects.toThrow(
        'OpenRouter error: No auth credentials found'
      );
    });

    it('falls back to the status text for non-JSON bodies', async () => {
      mockFetch.mockResolvedValue(
        new Response('<html>Bad gateway</html>', {
          status: 500,
          statusText: 'Internal Server Error',
        })
      );

      await expect(openRouterChat(baseOptions())).rejects.toThrow(
        'OpenRouter error: Internal Server Error'
      );
    });

    it('falls back to the status code when there is no status text', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 500 }));

      await expect(openRouterChat(baseOptions())).rejects.toThrow('OpenRouter error: HTTP 500');
    });

    it('does not retry non-retryable statuses', async () => {
      for (const status of [400, 401, 404, 500]) {
        mockFetch.mockReset();
        mockFetch.mockResolvedValue(new Response('', { status }));

        await expect(openRouterChat(baseOptions())).rejects.toThrow(`HTTP ${status}`);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      }
    });

    it('propagates network failures', async () => {
      mockFetch.mockRejectedValue(new TypeError('Failed to fetch'));

      await expect(openRouterChat(baseOptions())).rejects.toThrow('Failed to fetch');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('retry', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it.each([429, 502, 503])(
      'retries a %i response and returns the next success',
      async (status) => {
        mockFetch
          .mockResolvedValueOnce(new Response('', { status }))
          .mockResolvedValueOnce(textCompletion('second try'));

        const promise = openRouterChat(baseOptions());

        await vi.advanceTimersByTimeAsync(999);
        expect(mockFetch).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        await expect(promise).resolves.toEqual(['second try']);
        expect(mockFetch).toHaveBeenCalledTimes(2);
      }
    );

    it('waits longer before the third attempt and sends the same request each time', async () => {
      mockFetch
        .mockResolvedValueOnce(new Response('', { status: 429 }))
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(textCompletion('third try'));

      const promise = openRouterChat(baseOptions({ chat: { ...CHAT, temperature: 0.5 } }));

      await vi.advanceTimersByTimeAsync(1000);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1999);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toEqual(['third try']);
      expect(mockFetch).toHaveBeenCalledTimes(3);

      expect(sentBody(1)).toEqual(sentBody(0));
      expect(sentBody(2)).toEqual(sentBody(0));
      expect(mockFetch.mock.calls[1][1].signal).not.toBe(mockFetch.mock.calls[0][1].signal);
    });

    it('gives up after three attempts', async () => {
      mockFetch.mockImplementation(async () =>
        jsonResponse({ error: { message: 'Rate limited' } }, { status: 429 })
      );

      const promise = openRouterChat(baseOptions());
      const assertion = expect(promise).rejects.toThrow('OpenRouter error: Rate limited');

      await vi.advanceTimersByTimeAsync(3000);
      await assertion;
      expect(mockFetch).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('stops retrying when the run is aborted between attempts', async () => {
      mockFetch.mockImplementation(async () => new Response('', { status: 503 }));
      const controller = new AbortController();

      const promise = openRouterChat(baseOptions({ signal: controller.signal }));
      const assertion = expect(promise).rejects.toMatchObject({
        name: 'AbortError',
        message: STOPPED_MESSAGE,
      });

      await vi.advanceTimersByTimeAsync(500);
      controller.abort();
      await vi.advanceTimersByTimeAsync(500);
      await assertion;

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('abort', () => {
    it('does not call the API when the signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        openRouterChat(baseOptions({ signal: controller.signal }))
      ).rejects.toMatchObject({ name: 'AbortError', message: STOPPED_MESSAGE });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('aborts the in-flight request and rejects with a cancellation error', async () => {
      mockFetch.mockImplementation(hangingFetch);
      const controller = new AbortController();

      const promise = openRouterChat(baseOptions({ signal: controller.signal }));
      const assertion = expect(promise).rejects.toMatchObject({
        name: 'AbortError',
        message: STOPPED_MESSAGE,
      });

      await Promise.resolve();
      const requestSignal = mockFetch.mock.calls[0][1].signal as AbortSignal;
      expect(requestSignal.aborted).toBe(false);

      controller.abort();
      await assertion;
      expect(requestSignal.aborted).toBe(true);
    });

    it('rejects with a cancellation error when aborted while streaming', async () => {
      const encoder = new TextEncoder();
      const controller = new AbortController();
      mockFetch.mockImplementation(async (_url: string, init: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(encoder.encode(delta('partial')));
            init.signal?.addEventListener('abort', () => {
              const error = new Error('The operation was aborted.');
              error.name = 'AbortError';
              streamController.error(error);
            });
          },
        });
        return new Response(stream, { status: 200 });
      });
      const onPartialText = vi.fn(() => controller.abort());

      await expect(
        openRouterChat(baseOptions({ signal: controller.signal, onPartialText }))
      ).rejects.toMatchObject({ name: 'AbortError', message: STOPPED_MESSAGE });
      expect(onPartialText).toHaveBeenCalledWith('partial');
    });
  });

  describe('timeout', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('aborts the request and reports a timeout', async () => {
      mockFetch.mockImplementation(hangingFetch);

      const promise = openRouterChat(baseOptions({ timeoutMs: 5000 }));
      const assertion = expect(promise).rejects.toThrow('OpenRouter request timed out after 5s');

      await vi.advanceTimersByTimeAsync(4999);
      expect((mockFetch.mock.calls[0][1].signal as AbortSignal).aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect((mockFetch.mock.calls[0][1].signal as AbortSignal).aborted).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('reports a user abort as a cancellation, not a timeout', async () => {
      mockFetch.mockImplementation(hangingFetch);
      const controller = new AbortController();

      const promise = openRouterChat(baseOptions({ timeoutMs: 5000, signal: controller.signal }));
      const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

      await vi.advanceTimersByTimeAsync(1000);
      controller.abort();
      await assertion;
    });

    it('clears the timeout timer after a successful response', async () => {
      mockFetch.mockResolvedValue(textCompletion('fast'));

      await expect(openRouterChat(baseOptions({ timeoutMs: 5000 }))).resolves.toEqual(['fast']);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
