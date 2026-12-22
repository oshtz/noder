/**
 * A paid generation must survive a bad connection. Error texts are the ones the
 * Rust backend produces.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { RemoteJob, RunHooks } from '../types';
import { runFalRequest } from './fal';
import { readPendingJobs, settleJob } from './remoteJob';
import { runReplicatePrediction } from './replicate';

const mockInvoke = vi.mocked(invoke);
const OUTPUT = 'https://replicate.delivery/out.png';
const HANDLE = {
  requestId: 'job-1',
  statusUrl: 'https://queue.fal.run/m/requests/job-1/status',
  responseUrl: 'https://queue.fal.run/m/requests/job-1',
  cancelUrl: 'https://queue.fal.run/m/requests/job-1/cancel',
};

/** The same scenario on both providers. Steps are answers, or errors to throw. */
const providers = {
  replicate: {
    submit: 'replicate_create_prediction',
    status: 'replicate_get_prediction',
    cancel: 'replicate_cancel_prediction',
    submitted: { id: 'job-1', status: 'starting' },
    running: { id: 'job-1', status: 'processing' },
    done: { id: 'job-1', status: 'succeeded', output: OUTPUT },
    failed: { id: 'job-1', status: 'failed', error: 'bad input' },
    error: (status: string) => `Replicate API error (${status}): details`,
    offline: 'Failed to get prediction: error sending request for url',
    job: { provider: 'replicate', id: 'job-0', startedAt: Date.now() } as RemoteJob,
    run: (hooks: RunHooks) => runReplicatePrediction('o/m', {}, 'image', hooks),
  },
  fal: {
    submit: 'fal_submit',
    status: 'fal_status',
    cancel: 'fal_cancel',
    submitted: HANDLE,
    running: { status: 'IN_PROGRESS' },
    done: { status: 'COMPLETED' },
    failed: { status: 'FAILED', error: 'bad input' },
    error: (status: string) => `fal.ai API error (${parseInt(status, 10)}): details`,
    offline: 'Failed to reach fal.ai: error sending request for url',
    job: { provider: 'fal', id: 'job-0', startedAt: Date.now(), ...HANDLE } as RemoteJob,
    run: (hooks: RunHooks) => runFalRequest('fal-ai/m', {}, 'image', hooks),
  },
};

let script: Record<string, unknown[]>;
const calls = (command: string) => mockInvoke.mock.calls.filter(([name]) => name === command);
/** Settle the run while time passes, without an unhandled rejection. */
const finish = async <T>(run: Promise<T>, ms = 20 * 60_000) => {
  const outcome = run.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error })
  );
  await vi.advanceTimersByTimeAsync(ms);
  return outcome;
};

beforeEach(() => {
  vi.useFakeTimers();
  mockInvoke.mockReset();
  // Each command works through its steps and then repeats the last one.
  mockInvoke.mockImplementation(async (command: string) => {
    const steps = script[command] ?? [];
    const step = steps.length > 1 ? steps.shift() : steps[0];
    if (typeof step === 'string') throw step;
    return step;
  });
});
afterEach(() => vi.useRealTimers());

describe.each(Object.entries(providers))('%s', (_name, p) => {
  it('keeps waiting through failed status checks', async () => {
    script = {
      [p.submit]: [p.submitted],
      [p.status]: [p.offline, p.error('502 Bad Gateway'), p.error('429 Too Many'), p.done],
      fal_result: [{ images: [] }],
    };
    const { value, error } = await finish(p.run({}));
    expect(error).toBeUndefined();
    expect(value).toMatchObject({ id: 'job-1' });
    expect(calls(p.submit)).toHaveLength(1);
    expect(calls(p.cancel)).toHaveLength(0);
  });

  it('keeps the job, uncancelled, when contact is lost for good', async () => {
    const onJob = vi.fn();
    script = { [p.submit]: [p.submitted], [p.status]: [p.offline] };
    const { error } = await finish(p.run({ onJob, timeoutMs: 60_000 }));
    expect(String(error)).toContain('run this again to pick up its result');
    expect(calls(p.cancel)).toHaveLength(0);
    expect(onJob.mock.calls).toEqual([[expect.objectContaining({ id: 'job-1' })]]);
  });

  it('gives up at once on an error that will not go away', async () => {
    const onJob = vi.fn();
    script = { [p.submit]: [p.submitted], [p.status]: [p.error('404 Not Found')] };
    const { error } = await finish(p.run({ onJob }));
    expect(String(error)).toContain('404');
    expect(calls(p.status)).toHaveLength(1);
    expect(onJob).toHaveBeenLastCalledWith(null);
  });

  it('waits out a rate limit when submitting', async () => {
    script = {
      [p.submit]: [p.error('429 Too Many Requests') + ' resets in ~10s', p.submitted],
      [p.status]: [p.done],
      fal_result: [{}],
    };
    expect((await finish(p.run({}))).error).toBeUndefined();
    expect(calls(p.submit)).toHaveLength(2);
  });

  it('honours the wait the provider asks for', async () => {
    script = { [p.submit]: [p.error('429 Too Many Requests') + '. Limit resets in ~30s.'] };
    const controller = new AbortController();
    const stopped = expect(p.run({ signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(calls(p.submit)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls(p.submit)).toHaveLength(2);
    controller.abort();
    await stopped;
  });

  it.each([p.offline, p.error('500 Internal'), p.error('402 Payment Required')])(
    'never submits again after "%s"',
    async (failure) => {
      script = { [p.submit]: [failure] };
      const { error } = await finish(p.run({}));
      expect(error).toBe(failure);
      expect(calls(p.submit)).toHaveLength(1);
    }
  );

  it('picks up an earlier job without submitting', async () => {
    const onJob = vi.fn();
    script = {
      [p.status]: [p.running, p.done],
      fal_result: [{ images: [{ url: OUTPUT }] }],
    };
    const { value } = await finish(p.run({ resume: p.job, onJob }));
    expect(value).toMatchObject({ id: 'job-0' });
    expect(calls(p.submit)).toHaveLength(0);
    expect(onJob.mock.calls).toEqual([[null]]);
  });

  it('submits a new job when the earlier one is gone or failed', async () => {
    for (const earlier of [p.error('404 Not Found'), p.failed]) {
      mockInvoke.mockClear();
      script = {
        [p.submit]: [p.submitted],
        [p.status]: [earlier, p.done],
        fal_result: [{ images: [] }],
      };
      const { value } = await finish(p.run({ resume: p.job }));
      expect(value).toMatchObject({ id: 'job-1' });
      expect(calls(p.submit)).toHaveLength(1);
    }
  });

  it('does not submit when it cannot tell what became of the earlier job', async () => {
    for (const problem of [p.offline, p.error('401 Unauthorized')]) {
      const onJob = vi.fn();
      script = { [p.status]: [problem] };
      const { error } = await finish(p.run({ resume: p.job, onJob, timeoutMs: 30_000 }));
      expect(error).toBeDefined();
      expect(onJob).not.toHaveBeenCalled();
    }
    expect(calls(p.submit)).toHaveLength(0);
  });

  it('cancels and forgets the job when stopped', async () => {
    const onJob = vi.fn();
    const controller = new AbortController();
    script = { [p.submit]: [p.submitted], [p.status]: [p.offline] };
    const run = finish(p.run({ signal: controller.signal, onJob }), 5_000);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect((await run).error).toMatchObject({ name: 'AbortError' });
    expect(calls(p.cancel)).toHaveLength(1);
    expect(onJob).toHaveBeenLastCalledWith(null);
  });
});

describe('fal results', () => {
  const run = (result: unknown[], onJob = vi.fn()) => {
    script = {
      fal_submit: [HANDLE],
      fal_status: [{ status: 'COMPLETED' }],
      fal_result: result,
    };
    return finish(providers.fal.run({ onJob }));
  };

  it('fetches a finished result again after a hiccup', async () => {
    const { value } = await run(['fal.ai API error (503): busy', { images: [] }]);
    expect(value).toEqual({ id: 'job-1', result: { images: [] } });
  });

  it('keeps the job when the result stays out of reach', async () => {
    const onJob = vi.fn();
    const { error } = await run(['fal.ai request timed out.'], onJob);
    expect(String(error)).toContain('run this again');
    expect(onJob).not.toHaveBeenCalledWith(null);
  });

  it('reports the model error behind a 500 straight away', async () => {
    const { error } = await run(['fal.ai API error (500): model crashed']);
    expect(error).toBe('fal.ai API error (500): model crashed');
    expect(calls('fal_result')).toHaveLength(1);
  });
});

describe('readPendingJobs', () => {
  const job = (extra: object) => ({
    provider: 'replicate',
    id: 'x',
    startedAt: Date.now(),
    ...extra,
  });

  it('ignores records that are old, malformed or already over', () => {
    const over = job({ id: 'over' }) as RemoteJob;
    settleJob(over);
    const good = job({ id: 'good' });
    expect(
      readPendingJobs({
        good,
        over,
        old: job({ startedAt: Date.now() - 56 * 60_000 }),
        path: job({ id: '../models' }),
        other: job({ provider: 'openai' }),
        undated: job({ startedAt: undefined }),
        none: null,
      })
    ).toEqual({ good });
    expect(readPendingJobs('nonsense')).toEqual({});
  });
});
