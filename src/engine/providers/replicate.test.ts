import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { STOPPED_MESSAGE } from '../errors';
import { DEFAULT_TIMEOUT_MS, pollDelayMs } from './remoteJob';
import { runReplicatePrediction } from './replicate';

const mockInvoke = vi.mocked(invoke);

type Handler = (args: any) => unknown;

/** Route `invoke(command, args)` to per-command handlers; unknown commands fail the test. */
function routeInvoke(handlers: Record<string, Handler>): void {
  mockInvoke.mockImplementation(async (command: string, args?: unknown) => {
    const handler = handlers[command];
    if (!handler) throw new Error(`Unexpected command: ${command}`);
    return handler(args);
  });
}

const callsTo = (command: string): unknown[] =>
  mockInvoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);

describe('pollDelayMs', () => {
  it('polls every second for the first 10 seconds', () => {
    expect(pollDelayMs(0)).toBe(1000);
    expect(pollDelayMs(9_999)).toBe(1000);
  });

  it('polls every 2 seconds up to a minute', () => {
    expect(pollDelayMs(10_000)).toBe(2000);
    expect(pollDelayMs(59_999)).toBe(2000);
  });

  it('polls every 3 seconds after a minute', () => {
    expect(pollDelayMs(60_000)).toBe(3000);
    expect(pollDelayMs(10 * 60_000)).toBe(3000);
  });
});

describe('DEFAULT_TIMEOUT_MS', () => {
  it('gives each output type its own time limit', () => {
    expect(DEFAULT_TIMEOUT_MS).toEqual({
      text: 180_000,
      image: 300_000,
      audio: 360_000,
      video: 900_000,
    });
  });
});

describe('runReplicatePrediction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockInvoke.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates a prediction, polls until it succeeds and returns the output', async () => {
    const statuses = ['processing', 'succeeded'];
    routeInvoke({
      replicate_create_prediction: () => ({ id: 'pred-1', status: 'starting' }),
      replicate_get_prediction: () => {
        const status = statuses.shift();
        return status === 'succeeded'
          ? { id: 'pred-1', status, output: ['https://replicate.delivery/out.png'] }
          : { id: 'pred-1', status };
      },
    });

    const promise = runReplicatePrediction('owner/model', { prompt: 'a cat' }, 'image');

    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('replicate_create_prediction')).toEqual([
      { model: 'owner/model', input: { prompt: 'a cat' } },
    ]);
    // The first poll waits for the poll delay.
    expect(callsTo('replicate_get_prediction')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(callsTo('replicate_get_prediction')).toEqual([{ predictionId: 'pred-1' }]);

    await vi.advanceTimersByTimeAsync(1000);
    await expect(promise).resolves.toEqual({
      id: 'pred-1',
      output: ['https://replicate.delivery/out.png'],
    });
    expect(callsTo('replicate_get_prediction')).toHaveLength(2);
    expect(callsTo('replicate_cancel_prediction')).toHaveLength(0);
  });

  it('returns without polling when the prediction is already finished', async () => {
    routeInvoke({
      replicate_create_prediction: () => ({ id: 'pred-2', status: 'succeeded', output: 'done' }),
    });

    await expect(runReplicatePrediction('owner/model', {}, 'text')).resolves.toEqual({
      id: 'pred-2',
      output: 'done',
    });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('backs off the polling interval for long-running predictions', async () => {
    routeInvoke({
      replicate_create_prediction: () => ({ id: 'pred-3', status: 'starting' }),
      replicate_get_prediction: () => ({ id: 'pred-3', status: 'processing' }),
    });
    const controller = new AbortController();
    const promise = runReplicatePrediction('owner/model', {}, 'video', {
      signal: controller.signal,
    });
    const settled = promise.catch((error) => error);

    // 10 polls in the first 10 seconds (one per second).
    await vi.advanceTimersByTimeAsync(10_000);
    expect(callsTo('replicate_get_prediction')).toHaveLength(10);

    // Then one every 2 seconds until the first minute is over.
    await vi.advanceTimersByTimeAsync(50_000);
    expect(callsTo('replicate_get_prediction')).toHaveLength(35);

    // Then one every 3 seconds.
    await vi.advanceTimersByTimeAsync(9_000);
    expect(callsTo('replicate_get_prediction')).toHaveLength(38);

    controller.abort();
    await settled;
  });

  it('throws the provider error when the prediction fails', async () => {
    routeInvoke({
      replicate_create_prediction: () => ({ id: 'pred-4', status: 'starting' }),
      replicate_get_prediction: () => ({
        id: 'pred-4',
        status: 'failed',
        error: 'NSFW content detected',
      }),
    });

    const promise = runReplicatePrediction('owner/model', {}, 'image');
    const assertion = expect(promise).rejects.toThrow('NSFW content detected');

    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(callsTo('replicate_cancel_prediction')).toHaveLength(0);
  });

  it('uses a generic message when a failed prediction has no error text', async () => {
    routeInvoke({
      replicate_create_prediction: () => ({ id: 'pred-5', status: 'failed', error: null }),
    });

    await expect(runReplicatePrediction('owner/model', {}, 'image')).rejects.toThrow(
      'Prediction failed'
    );
  });

  it('reports a prediction canceled on the provider side', async () => {
    routeInvoke({
      replicate_create_prediction: () => ({ id: 'pred-6', status: 'starting' }),
      replicate_get_prediction: () => ({ id: 'pred-6', status: 'canceled' }),
    });

    const promise = runReplicatePrediction('owner/model', {}, 'image');
    const assertion = expect(promise).rejects.toThrow('Prediction was canceled');

    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
  });

  it('propagates a failure to create the prediction', async () => {
    mockInvoke.mockRejectedValue('Replicate API key not configured. Please add it in Settings.');

    await expect(runReplicatePrediction('owner/model', {}, 'image')).rejects.toBe(
      'Replicate API key not configured. Please add it in Settings.'
    );
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('propagates a polling failure', async () => {
    routeInvoke({
      replicate_create_prediction: () => ({ id: 'pred-7', status: 'starting' }),
      replicate_get_prediction: () => {
        throw new Error('network down');
      },
    });

    const promise = runReplicatePrediction('owner/model', {}, 'image');
    const assertion = expect(promise).rejects.toThrow('network down');

    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
  });

  describe('abort', () => {
    it('does not create a prediction when the signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(
        runReplicatePrediction('owner/model', {}, 'image', { signal: controller.signal })
      ).rejects.toMatchObject({ name: 'AbortError', message: STOPPED_MESSAGE });
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('cancels the prediction on Replicate when aborted while waiting', async () => {
      routeInvoke({
        replicate_create_prediction: () => ({ id: 'pred-8', status: 'starting' }),
        replicate_get_prediction: () => ({ id: 'pred-8', status: 'processing' }),
        replicate_cancel_prediction: () => undefined,
      });
      const controller = new AbortController();

      const promise = runReplicatePrediction('owner/model', {}, 'image', {
        signal: controller.signal,
      });
      const assertion = expect(promise).rejects.toMatchObject({
        name: 'AbortError',
        message: STOPPED_MESSAGE,
      });

      await vi.advanceTimersByTimeAsync(1500);
      expect(callsTo('replicate_get_prediction')).toHaveLength(1);

      controller.abort();
      await assertion;

      expect(callsTo('replicate_cancel_prediction')).toEqual([{ predictionId: 'pred-8' }]);
      // No more polling after the abort.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(callsTo('replicate_get_prediction')).toHaveLength(1);
    });

    it('cancels a prediction that was being created when the abort arrived', async () => {
      let finishCreate: (value: unknown) => void = () => {};
      routeInvoke({
        replicate_create_prediction: () =>
          new Promise((resolve) => {
            finishCreate = resolve;
          }),
        replicate_cancel_prediction: () => undefined,
      });
      const controller = new AbortController();

      const promise = runReplicatePrediction('owner/model', {}, 'image', {
        signal: controller.signal,
      });
      const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      finishCreate({ id: 'pred-9', status: 'starting' });
      await assertion;

      expect(callsTo('replicate_cancel_prediction')).toEqual([{ predictionId: 'pred-9' }]);
      expect(callsTo('replicate_get_prediction')).toHaveLength(0);
    });

    it('still reports the abort when cancelling fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      routeInvoke({
        replicate_create_prediction: () => ({ id: 'pred-10', status: 'starting' }),
        replicate_cancel_prediction: () => {
          throw new Error('cancel failed');
        },
      });
      const controller = new AbortController();

      const promise = runReplicatePrediction('owner/model', {}, 'image', {
        signal: controller.signal,
      });
      const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });

      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await assertion;

      expect(callsTo('replicate_cancel_prediction')).toHaveLength(1);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe('timeout', () => {
    it('cancels the prediction and throws once the time limit has passed', async () => {
      routeInvoke({
        replicate_create_prediction: () => ({ id: 'pred-11', status: 'starting' }),
        replicate_get_prediction: () => ({ id: 'pred-11', status: 'processing' }),
        replicate_cancel_prediction: () => undefined,
      });

      const promise = runReplicatePrediction('owner/model', {}, 'image', { timeoutMs: 3000 });
      const assertion = expect(promise).rejects.toThrow('Prediction timed out after 3s');

      await vi.advanceTimersByTimeAsync(2999);
      expect(callsTo('replicate_cancel_prediction')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await assertion;

      expect(callsTo('replicate_get_prediction')).toHaveLength(3);
      expect(callsTo('replicate_cancel_prediction')).toEqual([{ predictionId: 'pred-11' }]);
    });

    it('uses the default time limit of the output type', async () => {
      routeInvoke({
        replicate_create_prediction: () => ({ id: 'pred-12', status: 'starting' }),
        replicate_get_prediction: () => ({ id: 'pred-12', status: 'processing' }),
        replicate_cancel_prediction: () => undefined,
      });

      const promise = runReplicatePrediction('owner/model', {}, 'text');
      const assertion = expect(promise).rejects.toThrow('Prediction timed out after 180s');

      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS.text - 1000);
      expect(callsTo('replicate_cancel_prediction')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(3000);
      await assertion;
      expect(callsTo('replicate_cancel_prediction')).toEqual([{ predictionId: 'pred-12' }]);
    });

    it('does not time out a prediction that finishes in time', async () => {
      const statuses = ['processing', 'succeeded'];
      routeInvoke({
        replicate_create_prediction: () => ({ id: 'pred-13', status: 'starting' }),
        replicate_get_prediction: () => ({ id: 'pred-13', status: statuses.shift(), output: 'ok' }),
      });

      const promise = runReplicatePrediction('owner/model', {}, 'text', { timeoutMs: 3000 });
      await vi.advanceTimersByTimeAsync(2000);

      await expect(promise).resolves.toEqual({ id: 'pred-13', output: 'ok' });
      expect(callsTo('replicate_cancel_prediction')).toHaveLength(0);
    });
  });
});
