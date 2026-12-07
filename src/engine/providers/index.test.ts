import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getApiKey } from '../../api/settings';
import { useSettingsStore } from '../../stores/useSettingsStore';
import { STOPPED_MESSAGE } from '../errors';
import type { PreparedRequest } from '../types';
import { runFalRequest } from './fal';
import { openRouterChat } from './openrouter';
import { runReplicatePrediction } from './replicate';
import * as resolveModule from './resolve';
import {
  DEFAULT_TIMEOUT_MS,
  PROVIDER_LABELS,
  resolveProvider,
  runPreparedRequest,
  toProviderModel,
} from './index';

vi.mock('../../api/settings', () => ({
  getApiKey: vi.fn(),
}));

vi.mock('./fal', () => ({
  runFalRequest: vi.fn(),
}));

vi.mock('./openrouter', () => ({
  openRouterChat: vi.fn(),
}));

vi.mock('./replicate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./replicate')>()),
  runReplicatePrediction: vi.fn(),
}));

const mockInvoke = vi.mocked(invoke);
const mockGetApiKey = vi.mocked(getApiKey);
const mockRunFal = vi.mocked(runFalRequest);
const mockOpenRouterChat = vi.mocked(openRouterChat);
const mockRunReplicate = vi.mocked(runReplicatePrediction);

const chatRequest = (
  provider: PreparedRequest['provider'],
  overrides: Record<string, unknown> = {}
): PreparedRequest =>
  ({
    mode: 'chat',
    provider,
    model: 'some-model',
    outputType: 'text',
    chat: { messages: [{ role: 'user', content: 'Say hello' }] },
    ...overrides,
  }) as PreparedRequest;

beforeEach(() => {
  mockInvoke.mockReset();
  mockGetApiKey.mockReset();
  mockRunFal.mockReset();
  mockOpenRouterChat.mockReset();
  mockRunReplicate.mockReset();
  useSettingsStore.setState({ openRouterApiKey: '' });
});

describe('runPreparedRequest', () => {
  it('throws before calling any provider when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    useSettingsStore.setState({ openRouterApiKey: 'sk-or-store' });

    const requests: PreparedRequest[] = [
      { mode: 'prediction', provider: 'replicate', model: 'o/m', outputType: 'image', input: {} },
      { mode: 'prediction', provider: 'fal', model: 'fal-ai/m', outputType: 'image', input: {} },
      chatRequest('openrouter'),
      chatRequest('openai'),
    ];

    for (const request of requests) {
      await expect(
        runPreparedRequest(request, { signal: controller.signal })
      ).rejects.toMatchObject({ name: 'AbortError', message: STOPPED_MESSAGE });
    }

    expect(mockRunReplicate).not.toHaveBeenCalled();
    expect(mockRunFal).not.toHaveBeenCalled();
    expect(mockOpenRouterChat).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  describe('Replicate predictions', () => {
    it('runs the prediction and extracts media values', async () => {
      mockRunReplicate.mockResolvedValue({
        id: 'pred-1',
        output: ['https://replicate.delivery/a.png', 'https://replicate.delivery/b.png'],
      });
      const hooks = { signal: new AbortController().signal, timeoutMs: 1234 };

      const result = await runPreparedRequest(
        {
          mode: 'prediction',
          provider: 'replicate',
          model: 'black-forest-labs/flux-schnell',
          outputType: 'image',
          input: { prompt: 'a cat' },
        },
        hooks
      );

      expect(mockRunReplicate).toHaveBeenCalledTimes(1);
      expect(mockRunReplicate).toHaveBeenCalledWith(
        'black-forest-labs/flux-schnell',
        { prompt: 'a cat' },
        'image',
        hooks
      );
      expect(result).toEqual({
        id: 'pred-1',
        values: ['https://replicate.delivery/a.png', 'https://replicate.delivery/b.png'],
      });
      expect(mockRunFal).not.toHaveBeenCalled();
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('joins streamed text output into one value', async () => {
      mockRunReplicate.mockResolvedValue({ id: 'pred-2', output: ['Hel', 'lo'] });

      const result = await runPreparedRequest({
        mode: 'prediction',
        provider: 'replicate',
        model: 'meta/meta-llama-3-70b-instruct',
        outputType: 'text',
        input: { prompt: 'hi' },
      });

      expect(result).toEqual({ id: 'pred-2', values: ['Hello'] });
      expect(mockRunReplicate.mock.calls[0][3]).toEqual({});
    });

    it('fails when the output has no usable files', async () => {
      mockRunReplicate.mockResolvedValue({ id: 'pred-3', output: null });

      await expect(
        runPreparedRequest({
          mode: 'prediction',
          provider: 'replicate',
          model: 'o/m',
          outputType: 'video',
          input: {},
        })
      ).rejects.toThrow('Unexpected output format');
    });

    it('propagates prediction errors', async () => {
      mockRunReplicate.mockRejectedValue(new Error('Prediction failed'));

      await expect(
        runPreparedRequest({
          mode: 'prediction',
          provider: 'replicate',
          model: 'o/m',
          outputType: 'image',
          input: {},
        })
      ).rejects.toThrow('Prediction failed');
    });
  });

  describe('fal.ai requests', () => {
    it('runs the request and extracts values from the fal result shape', async () => {
      mockRunFal.mockResolvedValue({
        id: 'req-1',
        result: { video: { url: 'https://fal.media/files/v.mp4' } },
      });
      const hooks = { signal: new AbortController().signal };

      const result = await runPreparedRequest(
        {
          mode: 'prediction',
          provider: 'fal',
          model: 'fal-ai/ltx-video',
          outputType: 'video',
          input: { prompt: 'waves' },
        },
        hooks
      );

      expect(mockRunFal).toHaveBeenCalledTimes(1);
      expect(mockRunFal).toHaveBeenCalledWith(
        'fal-ai/ltx-video',
        { prompt: 'waves' },
        'video',
        hooks
      );
      expect(result).toEqual({ id: 'req-1', values: ['https://fal.media/files/v.mp4'] });
      expect(mockRunReplicate).not.toHaveBeenCalled();
    });

    it('fails when the result has no files', async () => {
      mockRunFal.mockResolvedValue({ id: 'req-2', result: { seed: 1 } });

      await expect(
        runPreparedRequest({
          mode: 'prediction',
          provider: 'fal',
          model: 'fal-ai/flux/dev',
          outputType: 'image',
          input: {},
        })
      ).rejects.toThrow('fal.ai returned no output files');
    });
  });

  describe('OpenRouter chat', () => {
    const request = chatRequest('openrouter', {
      model: 'openai/gpt-4o-mini',
      chat: {
        messages: [{ role: 'user', content: 'Say hello' }],
        system: 'Be brief.',
        temperature: 0.4,
        maxTokens: 100,
      },
    });

    it('uses the key from the settings store without asking the backend', async () => {
      useSettingsStore.setState({ openRouterApiKey: 'sk-or-store' });
      mockGetApiKey.mockResolvedValue('sk-or-backend');
      mockOpenRouterChat.mockResolvedValue(['Hello!']);
      const signal = new AbortController().signal;
      const onPartialText = vi.fn();

      const result = await runPreparedRequest(request, { signal, onPartialText });

      expect(mockGetApiKey).not.toHaveBeenCalled();
      expect(mockOpenRouterChat).toHaveBeenCalledTimes(1);
      expect(mockOpenRouterChat).toHaveBeenCalledWith({
        apiKey: 'sk-or-store',
        model: 'openai/gpt-4o-mini',
        chat: request.mode === 'chat' ? request.chat : undefined,
        outputType: 'text',
        signal,
        timeoutMs: DEFAULT_TIMEOUT_MS.text,
        onPartialText,
      });
      expect(result).toEqual({ values: ['Hello!'] });
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('falls back to the backend key when the store has none', async () => {
      mockGetApiKey.mockResolvedValue('sk-or-backend');
      mockOpenRouterChat.mockResolvedValue(['Hello!']);

      const result = await runPreparedRequest(request);

      expect(mockGetApiKey).toHaveBeenCalledTimes(1);
      expect(mockGetApiKey).toHaveBeenCalledWith('openrouter');
      expect(mockOpenRouterChat).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: 'sk-or-backend' })
      );
      expect(result).toEqual({ values: ['Hello!'] });
    });

    it('fails with a settings hint when neither the store nor the backend has a key', async () => {
      mockGetApiKey.mockResolvedValue(null);

      await expect(runPreparedRequest(request)).rejects.toThrow(
        'OpenRouter API key not configured. Please add it in Settings.'
      );
      expect(mockGetApiKey).toHaveBeenCalledWith('openrouter');
      expect(mockOpenRouterChat).not.toHaveBeenCalled();
    });

    it('treats a failing backend lookup as "no key"', async () => {
      mockGetApiKey.mockRejectedValue(new Error('settings file unreadable'));

      await expect(runPreparedRequest(request)).rejects.toThrow(
        'OpenRouter API key not configured. Please add it in Settings.'
      );
      expect(mockOpenRouterChat).not.toHaveBeenCalled();
    });

    it('uses the image time limit and returns one value per image', async () => {
      useSettingsStore.setState({ openRouterApiKey: 'sk-or-store' });
      mockOpenRouterChat.mockResolvedValue([
        'data:image/png;base64,AAAA',
        'data:image/png;base64,B',
      ]);

      const result = await runPreparedRequest(
        chatRequest('openrouter', { model: 'google/gemini-2.5-flash-image', outputType: 'image' })
      );

      expect(mockOpenRouterChat).toHaveBeenCalledWith(
        expect.objectContaining({
          outputType: 'image',
          timeoutMs: DEFAULT_TIMEOUT_MS.image,
          signal: undefined,
          onPartialText: undefined,
        })
      );
      expect(result).toEqual({ values: ['data:image/png;base64,AAAA', 'data:image/png;base64,B'] });
    });

    it('lets hooks.timeoutMs override the default time limit', async () => {
      useSettingsStore.setState({ openRouterApiKey: 'sk-or-store' });
      mockOpenRouterChat.mockResolvedValue(['ok']);

      await runPreparedRequest(request, { timeoutMs: 4321 });

      expect(mockOpenRouterChat).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 4321 }));
    });

    it('propagates OpenRouter errors', async () => {
      useSettingsStore.setState({ openRouterApiKey: 'sk-or-store' });
      mockOpenRouterChat.mockRejectedValue(new Error('OpenRouter error: Invalid model'));

      await expect(runPreparedRequest(request)).rejects.toThrow('OpenRouter error: Invalid model');
    });
  });

  describe('direct chat providers (llm_chat_completion)', () => {
    it.each([
      ['openai', 'openai'],
      ['anthropic', 'anthropic'],
      ['google', 'gemini'],
      ['ollama', 'ollama'],
      ['lmstudio', 'lmstudio'],
    ] as const)('sends %s requests to the backend as "%s"', async (provider, backendName) => {
      mockInvoke.mockResolvedValue({ text: 'Hello from the backend', model: 'x' });
      const messages = [{ role: 'user' as const, content: 'Say hello' }];

      const result = await runPreparedRequest(
        chatRequest(provider, {
          model: 'the-model',
          chat: { messages, system: 'Be brief.', temperature: 0.7, maxTokens: 300 },
        })
      );

      expect(mockInvoke).toHaveBeenCalledTimes(1);
      expect(mockInvoke).toHaveBeenCalledWith('llm_chat_completion', {
        request: {
          provider: backendName,
          model: 'the-model',
          messages,
          system: 'Be brief.',
          temperature: 0.7,
          maxTokens: 300,
        },
      });
      expect(result).toEqual({ values: ['Hello from the backend'] });
      expect(mockOpenRouterChat).not.toHaveBeenCalled();
      expect(mockGetApiKey).not.toHaveBeenCalled();
    });

    it('maps google to gemini', async () => {
      mockInvoke.mockResolvedValue({ text: 'hi' });

      await runPreparedRequest(chatRequest('google', { model: 'gemini-2.5-flash' }));

      const [command, args] = mockInvoke.mock.calls[0] as [string, { request: any }];
      expect(command).toBe('llm_chat_completion');
      expect(args.request.provider).toBe('gemini');
      expect(args.request.model).toBe('gemini-2.5-flash');
    });

    it('sends null for unset system, temperature and maxTokens', async () => {
      mockInvoke.mockResolvedValue({ text: 'hi' });

      await runPreparedRequest(chatRequest('openai', { model: 'gpt-4o-mini' }));

      expect(mockInvoke).toHaveBeenCalledWith('llm_chat_completion', {
        request: {
          provider: 'openai',
          model: 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'Say hello' }],
          system: null,
          temperature: null,
          maxTokens: null,
        },
      });
    });

    it('keeps a temperature of 0', async () => {
      mockInvoke.mockResolvedValue({ text: 'hi' });

      await runPreparedRequest(
        chatRequest('anthropic', {
          chat: { messages: [{ role: 'user', content: 'x' }], temperature: 0 },
        })
      );

      const [, args] = mockInvoke.mock.calls[0] as [string, { request: any }];
      expect(args.request.temperature).toBe(0);
    });

    it('passes multi-part messages through unchanged', async () => {
      mockInvoke.mockResolvedValue({ text: 'A cat.' });
      const messages = [
        {
          role: 'user' as const,
          content: [
            { type: 'text' as const, text: 'What is this?' },
            { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
      ];

      await runPreparedRequest(chatRequest('openai', { chat: { messages } }));

      const [, args] = mockInvoke.mock.calls[0] as [string, { request: any }];
      expect(args.request.messages).toEqual(messages);
    });

    it('returns an empty string when the backend sends no text', async () => {
      mockInvoke.mockResolvedValue(undefined);
      await expect(runPreparedRequest(chatRequest('ollama'))).resolves.toEqual({ values: [''] });

      mockInvoke.mockResolvedValue({ model: 'x' });
      await expect(runPreparedRequest(chatRequest('ollama'))).resolves.toEqual({ values: [''] });
    });

    it('propagates backend errors', async () => {
      mockInvoke.mockRejectedValue('OpenAI API key not configured');

      await expect(runPreparedRequest(chatRequest('openai'))).rejects.toBe(
        'OpenAI API key not configured'
      );
    });

    it('rejects as soon as the signal aborts, without waiting for the backend', async () => {
      mockInvoke.mockReturnValue(new Promise(() => {}));
      const controller = new AbortController();

      const promise = runPreparedRequest(chatRequest('anthropic'), { signal: controller.signal });
      const assertion = expect(promise).rejects.toMatchObject({
        name: 'AbortError',
        message: STOPPED_MESSAGE,
      });

      await Promise.resolve();
      expect(mockInvoke).toHaveBeenCalledTimes(1);

      controller.abort();
      await assertion;
    });

    it('resolves normally with a signal that never aborts', async () => {
      mockInvoke.mockResolvedValue({ text: 'done' });
      const controller = new AbortController();

      await expect(
        runPreparedRequest(chatRequest('lmstudio'), { signal: controller.signal })
      ).resolves.toEqual({ values: ['done'] });
    });

    it('refuses image output on providers that only do text', async () => {
      await expect(
        runPreparedRequest(chatRequest('openai', { outputType: 'image' }))
      ).rejects.toThrow('OpenAI cannot run this kind of node. Pick a different model.');
      await expect(
        runPreparedRequest(chatRequest('google', { outputType: 'image' }))
      ).rejects.toThrow('Google Gemini cannot run this kind of node. Pick a different model.');
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('refuses chat requests for providers without a chat backend', async () => {
      await expect(runPreparedRequest(chatRequest('replicate'))).rejects.toThrow(
        'Replicate cannot run this kind of node. Pick a different model.'
      );
      await expect(runPreparedRequest(chatRequest('fal'))).rejects.toThrow(
        'fal.ai cannot run this kind of node. Pick a different model.'
      );
      expect(mockInvoke).not.toHaveBeenCalled();
    });
  });
});

describe('re-exports', () => {
  it('exposes the provider helpers', () => {
    expect(resolveProvider).toBe(resolveModule.resolveProvider);
    expect(toProviderModel).toBe(resolveModule.toProviderModel);
    expect(PROVIDER_LABELS).toBe(resolveModule.PROVIDER_LABELS);
    expect(DEFAULT_TIMEOUT_MS.video).toBe(15 * 60_000);
  });
});
