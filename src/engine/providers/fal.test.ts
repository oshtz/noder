import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { STOPPED_MESSAGE } from '../errors';
import { runFalRequest } from './fal';
import { DEFAULT_TIMEOUT_MS } from './replicate';

const mockInvoke = vi.mocked(invoke);

type Handler = (args: any) => unknown;

function routeInvoke(handlers: Record<string, Handler>): void {
  mockInvoke.mockImplementation(async (command: string, args?: unknown) => {
    const handler = handlers[command];
    if (!handler) throw new Error(`Unexpected command: ${command}`);
    return handler(args);
  });
}

const callsTo = (command: string): unknown[] =>
  mockInvoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

const HANDLE = {
  requestId: 'req-1',
  statusUrl: 'https://queue.fal.run/fal-ai/flux/requests/req-1/status',
  responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/req-1',
  cancelUrl: 'https://queue.fal.run/fal-ai/flux/requests/req-1/cancel',
};

describe('runFalRequest', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockInvoke.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('submits, polls the status URL until completed and fetches the result', async () => {
    const statuses = ['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED'];
    const result = { images: [{ url: 'https://fal.media/files/out.png' }] };
    routeInvoke({
      fal_submit: () => HANDLE,
      fal_status: () => ({ status: statuses.shift() }),
      fal_result: () => result,
    });

    const promise = runFalRequest('fal-ai/flux/dev', { prompt: 'a cat' }, 'image');

    // The first status check happens right after submitting.
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('fal_submit')).toEqual([
      { model: 'fal-ai/flux/dev', input: { prompt: 'a cat' } },
    ]);
    expect(callsTo('fal_status')).toEqual([{ statusUrl: HANDLE.statusUrl }]);
    expect(callsTo('fal_result')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(callsTo('fal_status')).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1000);
    await expect(promise).resolves.toEqual({ id: 'req-1', result });

    expect(callsTo('fal_status')).toHaveLength(3);
    expect(callsTo('fal_result')).toEqual([{ responseUrl: HANDLE.responseUrl }]);
    expect(callsTo('fal_cancel')).toHaveLength(0);
  });

  it('fetches the result straight away when the request is already completed', async () => {
    routeInvoke({
      fal_submit: () => HANDLE,
      fal_status: () => ({ status: 'COMPLETED' }),
      fal_result: () => ({ video: { url: 'https://fal.media/v.mp4' } }),
    });

    await expect(runFalRequest('fal-ai/ltx-video', {}, 'video')).resolves.toEqual({
      id: 'req-1',
      result: { video: { url: 'https://fal.media/v.mp4' } },
    });
    expect(callsTo('fal_status')).toHaveLength(1);
  });

  it('reads the status case-insensitively', async () => {
    routeInvoke({
      fal_submit: () => HANDLE,
      fal_status: () => ({ status: 'completed' }),
      fal_result: () => ({ ok: true }),
    });

    await expect(runFalRequest('fal-ai/flux/dev', {}, 'image')).resolves.toEqual({
      id: 'req-1',
      result: { ok: true },
    });
  });

  it('keeps polling when the status is missing', async () => {
    const responses: unknown[] = [null, {}, { status: 'COMPLETED' }];
    routeInvoke({
      fal_submit: () => HANDLE,
      fal_status: () => responses.shift(),
      fal_result: () => ({ ok: true }),
    });

    const promise = runFalRequest('fal-ai/flux/dev', {}, 'image');
    await vi.advanceTimersByTimeAsync(2000);

    await expect(promise).resolves.toEqual({ id: 'req-1', result: { ok: true } });
    expect(callsTo('fal_status')).toHaveLength(3);
  });

  it('throws the provider error when the request fails', async () => {
    routeInvoke({
      fal_submit: () => HANDLE,
      fal_status: () => ({ status: 'FAILED', error: 'Content policy violation' }),
    });

    await expect(runFalRequest('fal-ai/flux/dev', {}, 'image')).rejects.toThrow(
      'Content policy violation'
    );
    expect(callsTo('fal_result')).toHaveLength(0);
    expect(callsTo('fal_cancel')).toHaveLength(0);
  });

  it('treats ERROR like FAILED and uses a generic message for non-string errors', async () => {
    routeInvoke({
      fal_submit: () => HANDLE,
      fal_status: () => ({ status: 'ERROR', error: { code: 500 } }),
    });

    await expect(runFalRequest('fal-ai/flux/dev', {}, 'image')).rejects.toThrow(
      'fal.ai request failed'
    );
  });

  it('propagates a failure to submit', async () => {
    mockInvoke.mockRejectedValue('fal.ai API key not configured');

    await expect(runFalRequest('fal-ai/flux/dev', {}, 'image')).rejects.toBe(
      'fal.ai API key not configured'
    );
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('propagates a failure to fetch the result', async () => {
    routeInvoke({
      fal_submit: () => HANDLE,
      fal_status: () => ({ status: 'COMPLETED' }),
      fal_result: () => {
        throw new Error('result expired');
      },
    });

    await expect(runFalRequest('fal-ai/flux/dev', {}, 'image')).rejects.toThrow('result expired');
  });

  describe('abort', () => {
    it('does not submit when the signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        runFalRequest('fal-ai/flux/dev', {}, 'image', { signal: controller.signal })
      ).rejects.toMatchObject({ name: 'AbortError', message: STOPPED_MESSAGE });
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('cancels the queued request when aborted while waiting', async () => {
      routeInvoke({
        fal_submit: () => HANDLE,
        fal_status: () => ({ status: 'IN_PROGRESS' }),
        fal_cancel: () => undefined,
      });
      const controller = new AbortController();

      const promise = runFalRequest('fal-ai/flux/dev', {}, 'image', { signal: controller.signal });
      const assertion = expect(promise).rejects.toMatchObject({
        name: 'AbortError',
        message: STOPPED_MESSAGE,
      });

      await vi.advanceTimersByTimeAsync(1500);
      expect(callsTo('fal_status')).toHaveLength(2);

      controller.abort();
      await assertion;

      expect(callsTo('fal_cancel')).toEqual([{ cancelUrl: HANDLE.cancelUrl }]);
      expect(callsTo('fal_result')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(callsTo('fal_status')).toHaveLength(2);
    });

    it('still reports the abort when cancelling fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      routeInvoke({
        fal_submit: () => HANDLE,
        fal_status: () => ({ status: 'IN_QUEUE' }),
        fal_cancel: () => {
          throw new Error('cancel failed');
        },
      });
      const controller = new AbortController();

      const promise = runFalRequest('fal-ai/flux/dev', {}, 'image', { signal: controller.signal });
      const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await assertion;

      expect(callsTo('fal_cancel')).toHaveLength(1);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe('timeout', () => {
    it('cancels the request and throws once the time limit has passed', async () => {
      routeInvoke({
        fal_submit: () => HANDLE,
        fal_status: () => ({ status: 'IN_PROGRESS' }),
        fal_cancel: () => undefined,
      });

      const promise = runFalRequest('fal-ai/flux/dev', {}, 'image', { timeoutMs: 3000 });
      const assertion = expect(promise).rejects.toThrow('fal.ai request timed out after 3s');

      await vi.advanceTimersByTimeAsync(2999);
      expect(callsTo('fal_cancel')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await assertion;

      expect(callsTo('fal_cancel')).toEqual([{ cancelUrl: HANDLE.cancelUrl }]);
      expect(callsTo('fal_result')).toHaveLength(0);
    });

    it('uses the default time limit of the output type', async () => {
      routeInvoke({
        fal_submit: () => HANDLE,
        fal_status: () => ({ status: 'IN_PROGRESS' }),
        fal_cancel: () => undefined,
      });

      const promise = runFalRequest('fal-ai/stable-audio', {}, 'audio');
      const assertion = expect(promise).rejects.toThrow('fal.ai request timed out after 360s');

      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS.audio - 1000);
      expect(callsTo('fal_cancel')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(3000);
      await assertion;
      expect(callsTo('fal_cancel')).toHaveLength(1);
    });

    it('returns a request that completes on the last check before the limit', async () => {
      const statuses = ['IN_PROGRESS', 'IN_PROGRESS', 'COMPLETED'];
      routeInvoke({
        fal_submit: () => HANDLE,
        fal_status: () => ({ status: statuses.shift() }),
        fal_result: () => ({ ok: true }),
      });

      const promise = runFalRequest('fal-ai/flux/dev', {}, 'image', { timeoutMs: 3000 });
      await vi.advanceTimersByTimeAsync(2000);

      await expect(promise).resolves.toEqual({ id: 'req-1', result: { ok: true } });
      expect(callsTo('fal_cancel')).toHaveLength(0);
    });
  });
});
