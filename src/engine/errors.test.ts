import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RunCancelledError,
  STOPPED_MESSAGE,
  abortableDelay,
  getErrorMessage,
  isAbortError,
  normalizeError,
  throwIfAborted,
} from './errors';

describe('RunCancelledError', () => {
  it('is an Error named AbortError with the stopped message', () => {
    const error = new RunCancelledError();

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AbortError');
    expect(error.message).toBe(STOPPED_MESSAGE);
    expect(STOPPED_MESSAGE).toBe('Workflow stopped by user');
  });

  it('accepts a custom message', () => {
    expect(new RunCancelledError('Cancelled').message).toBe('Cancelled');
  });
});

describe('isAbortError', () => {
  it('recognises RunCancelledError and DOM abort errors', () => {
    expect(isAbortError(new RunCancelledError())).toBe(true);

    const fetchAbort = new Error('The operation was aborted');
    fetchAbort.name = 'AbortError';
    expect(isAbortError(fetchAbort)).toBe(true);
  });

  it('rejects other errors and non-errors', () => {
    expect(isAbortError(new Error('boom'))).toBe(false);
    expect(isAbortError({ name: 'AbortError' })).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError(undefined)).toBe(false);
  });
});

describe('throwIfAborted', () => {
  it('does nothing without a signal or with a live signal', () => {
    expect(() => throwIfAborted()).not.toThrow();
    expect(() => throwIfAborted(new AbortController().signal)).not.toThrow();
  });

  it('throws RunCancelledError for an aborted signal', () => {
    const controller = new AbortController();
    controller.abort();

    expect(() => throwIfAborted(controller.signal)).toThrow(RunCancelledError);
    expect(() => throwIfAborted(controller.signal)).toThrow(STOPPED_MESSAGE);
  });
});

describe('abortableDelay', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves after the delay', async () => {
    const done = vi.fn();
    const promise = abortableDelay(1000).then(done);

    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await promise;
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(abortableDelay(1000, controller.signal)).rejects.toBeInstanceOf(RunCancelledError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects as soon as the signal aborts and clears the timer', async () => {
    const controller = new AbortController();
    const promise = abortableDelay(5000, controller.signal);
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'AbortError',
      message: STOPPED_MESSAGE,
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(1);

    controller.abort();
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves normally with a signal that never aborts and removes its listener', async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const promise = abortableDelay(200, controller.signal);

    await vi.advanceTimersByTimeAsync(200);
    await expect(promise).resolves.toBeUndefined();
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));

    // Aborting afterwards must not cause an unhandled rejection.
    controller.abort();
  });
});

describe('getErrorMessage', () => {
  it('uses the message of an Error', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom');
  });

  it('uses non-empty strings as they are', () => {
    expect(getErrorMessage('Replicate API key not configured.')).toBe(
      'Replicate API key not configured.'
    );
  });

  it('reads message or error from plain objects', () => {
    expect(getErrorMessage({ message: 'quota exceeded' })).toBe('quota exceeded');
    expect(getErrorMessage({ error: 'bad request' })).toBe('bad request');
    expect(getErrorMessage({ message: '  ', error: 'from error' })).toBe('from error');
  });

  it('prefers message over error', () => {
    expect(getErrorMessage({ message: 'm', error: 'e' })).toBe('m');
  });

  it('serializes other objects', () => {
    expect(getErrorMessage({ code: 500, detail: { reason: 'x' } })).toBe(
      '{"code":500,"detail":{"reason":"x"}}'
    );
    expect(getErrorMessage(['a', 1])).toBe('["a",1]');
  });

  it('stringifies numbers and booleans', () => {
    expect(getErrorMessage(404)).toBe('404');
    expect(getErrorMessage(false)).toBe('false');
  });

  it('falls back to "Unknown error"', () => {
    expect(getErrorMessage(null)).toBe('Unknown error');
    expect(getErrorMessage(undefined)).toBe('Unknown error');
    expect(getErrorMessage('')).toBe('Unknown error');
    expect(getErrorMessage({})).toBe('Unknown error');
  });

  it('handles objects that cannot be serialized', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(getErrorMessage(circular)).toBe('Unknown error');
  });

  it('treats a blank string as no message', () => {
    expect(getErrorMessage('   ')).toBe('Unknown error');
    expect(getErrorMessage('')).toBe('Unknown error');
  });

  it('handles an Error with an empty message', () => {
    expect(getErrorMessage(new Error(''))).toBe('Error');
  });
});

describe('normalizeError', () => {
  it('returns Error instances unchanged', () => {
    const error = new RunCancelledError();
    expect(normalizeError(error)).toBe(error);
  });

  it('wraps other values in an Error with a readable message', () => {
    const fromString = normalizeError('plain failure');
    expect(fromString).toBeInstanceOf(Error);
    expect(fromString.message).toBe('plain failure');

    expect(normalizeError({ message: 'from object' }).message).toBe('from object');
    expect(normalizeError(undefined).message).toBe('Unknown error');
  });
});
