/**
 * Generations that run on a provider's servers (Replicate, fal.ai) are paid for
 * once they are submitted. A failed status check says nothing about the
 * generation itself, so it must not end the wait for it.
 */

import { abortableDelay, getErrorMessage, isAbortError } from '../errors';
import { logger } from '../../utils/logger';
import type { OutputDataType, RemoteJob } from '../types';

/** How long each kind of generation may run before it is cancelled. */
export const DEFAULT_TIMEOUT_MS: Record<OutputDataType, number> = {
  text: 3 * 60_000,
  image: 5 * 60_000,
  audio: 6 * 60_000,
  video: 15 * 60_000,
};

/** Providers delete results after about an hour. */
const JOB_MAX_AGE_MS = 55 * 60_000;
const MAX_CHECK_DELAY_MS = 15_000;
const MAX_RATE_LIMIT_DELAY_MS = 60_000;
const SUBMIT_ATTEMPTS = 6;
const RESULT_ATTEMPTS = 4;

/** Poll quickly at first, then back off for long-running jobs. */
export function pollDelayMs(elapsedMs: number): number {
  if (elapsedMs < 10_000) return 1000;
  if (elapsedMs < 60_000) return 2000;
  return 3000;
}

/** The HTTP status in a backend error such as "fal.ai API error (429): ...". */
export function errorStatus(error: unknown): number | undefined {
  const match = /API error \((\d{3})\b/.exec(getErrorMessage(error));
  return match ? Number(match[1]) : undefined;
}

/** The provider could not be reached, or its answer was cut off. */
function isConnectionError(error: unknown): boolean {
  return /^(Failed to (get prediction|reach|read)\b|fal\.ai request timed out)/.test(
    getErrorMessage(error)
  );
}

/** Checking again later can succeed. */
function isTemporary(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === undefined) return isConnectionError(error);
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Doubles per failure, or waits as long as the provider asked ("resets in ~30s"). */
function backoffMs(error: unknown, failures: number, maxMs: number): number {
  const hint = /\b(?:in|after)\s+~?(\d+)\s*s/i.exec(getErrorMessage(error));
  const wait = hint ? (Number(hint[1]) + 1) * 1000 : 1000 * 2 ** failures;
  return Math.min(wait, maxMs);
}

/**
 * The provider stopped answering while a generation was running. It may well
 * finish, so it is neither cancelled nor forgotten.
 */
export class LostContactError extends Error {
  constructor(label: string, cause: unknown) {
    super(
      `Lost contact with ${label} (${getErrorMessage(cause)}). The generation may still finish: run this again to pick up its result.`
    );
    this.name = 'LostContactError';
  }
}

/**
 * Submit a generation, waiting while the provider limits the request rate.
 * Nothing else is retried: after a lost connection the first request may have
 * arrived, and sending it again would be paid for twice.
 */
export async function submitWithRetry<T>(
  submit: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await submit();
    } catch (error) {
      if (errorStatus(error) !== 429 || attempt >= SUBMIT_ATTEMPTS) throw error;
      // Items of a list hit the limit together; spread them out.
      const wait = backoffMs(error, attempt, MAX_RATE_LIMIT_DELAY_MS) + Math.random() * 500;
      logger.debug(`[Provider] Rate limited; trying again in ${Math.round(wait)}ms`);
      await abortableDelay(wait, signal);
    }
  }
}

export interface PollOptions<T> {
  label: string;
  /** State already known from submitting; otherwise checked straight away. */
  initial?: T;
  check: () => Promise<T>;
  isFinished: (state: T) => boolean;
  cancel: () => Promise<void>;
  timeoutMs: number;
  timeoutMessage: string;
  signal?: AbortSignal;
}

/** Check until the generation finishes, is stopped or runs out of time. */
export async function pollUntilFinished<T>(options: PollOptions<T>): Promise<T> {
  const { label, check, isFinished, cancel, timeoutMs, timeoutMessage, signal } = options;
  const startedAt = Date.now();
  let state = options.initial;
  let failures = 0;
  let lastError: unknown;

  try {
    for (;;) {
      if (state === undefined) {
        try {
          state = await check();
          failures = 0;
        } catch (error) {
          if (!isTemporary(error)) throw error;
          failures++;
          lastError = error;
          logger.warn(`[${label}] Status check failed; trying again:`, error);
        }
      }
      if (state !== undefined && isFinished(state)) return state;

      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= timeoutMs) {
        if (failures > 0) throw new LostContactError(label, lastError);
        await cancel();
        throw new Error(timeoutMessage);
      }
      const wait = failures > 0 ? backoffMs(lastError, failures - 1, MAX_CHECK_DELAY_MS) : 0;
      await abortableDelay(Math.max(pollDelayMs(elapsedMs), wait), signal);
      state = undefined;
    }
  } catch (error) {
    // Stop paying for a generation nobody is waiting for.
    if (isAbortError(error)) await cancel();
    throw error;
  }
}

/** Fetch the result of a finished generation. A 500 is the model's own error. */
export async function fetchResult<T>(
  label: string,
  fetch: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch();
    } catch (error) {
      if (!isTemporary(error) || errorStatus(error) === 500) throw error;
      if (attempt >= RESULT_ATTEMPTS) throw new LostContactError(label, error);
      await abortableDelay(backoffMs(error, attempt - 1, MAX_CHECK_DELAY_MS), signal);
    }
  }
}

/** True when the generation can still be picked up after this error. */
export function canPickUpLater(error: unknown): boolean {
  // 401: the API key has to be fixed first; the generation is unaffected.
  return error instanceof LostContactError || errorStatus(error) === 401;
}

/**
 * Wait for an earlier generation. Undefined when the provider no longer has it,
 * so that a new one has to be submitted.
 */
export async function resumeEarlier<T>(wait: () => Promise<T>): Promise<T | undefined> {
  try {
    return await wait();
  } catch (error) {
    const isGone =
      errorStatus(error) !== undefined || getErrorMessage(error).startsWith('Failed to parse');
    if (canPickUpLater(error) || !isGone) throw error;
    logger.warn('[Provider] The earlier generation is gone; submitting a new one:', error);
    return undefined;
  }
}

// =============================================================================
// Jobs kept on a node
// =============================================================================

/**
 * Jobs that ended during this session. Undo or an older draft can bring their
 * record back onto a node; a new run must not mistake the old result for its own.
 */
const settledJobs = new Set<string>();
const jobKey = (job: RemoteJob): string => `${job.provider}:${job.id}`;

export function settleJob(job: RemoteJob): void {
  settledJobs.add(jobKey(job));
}

/** The jobs stored on a node that can still be picked up. */
export function readPendingJobs(stored: unknown): Record<string, RemoteJob> {
  if (!stored || typeof stored !== 'object') return {};
  return Object.fromEntries(
    Object.entries(stored as Record<string, RemoteJob | null>).filter(
      (entry): entry is [string, RemoteJob] => {
        const job = entry[1];
        return (
          (job?.provider === 'replicate' || job?.provider === 'fal') &&
          typeof job.id === 'string' &&
          /^[\w-]+$/.test(job.id) &&
          Date.now() - Number(job.startedAt) < JOB_MAX_AGE_MS &&
          !settledJobs.has(jobKey(job))
        );
      }
    )
  );
}
