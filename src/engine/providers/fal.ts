/**
 * fal.ai queue requests: submit, poll, fetch result, cancel.
 */

import { invoke } from '@tauri-apps/api/core';
import { throwIfAborted } from '../errors';
import { logger } from '../../utils/logger';
import type { OutputDataType, RemoteJob, RunHooks } from '../types';
import {
  DEFAULT_TIMEOUT_MS,
  canPickUpLater,
  fetchResult,
  pollUntilFinished,
  resumeEarlier,
  submitWithRetry,
} from './remoteJob';

interface FalQueueHandle {
  requestId: string;
  statusUrl: string;
  responseUrl: string;
  cancelUrl: string;
}

interface FalStatus {
  status?: string;
  error?: unknown;
}

type FalJob = Extract<RemoteJob, { provider: 'fal' }>;
type FalOutcome = { result: unknown } | { failure: string };

const LABEL = 'fal.ai';
const FINISHED_STATES = new Set(['COMPLETED', 'FAILED', 'ERROR']);
const stateOf = (status: FalStatus | null): string => String(status?.status || '').toUpperCase();

async function cancelQuietly(job: FalJob): Promise<void> {
  try {
    await invoke('fal_cancel', { cancelUrl: job.cancelUrl });
  } catch (error) {
    logger.warn(`[fal] Failed to cancel request ${job.id}:`, error);
  }
}

export interface FalRunResult {
  id: string;
  result: unknown;
}

export async function runFalRequest(
  model: string,
  input: Record<string, unknown>,
  outputType: OutputDataType,
  hooks: RunHooks = {}
): Promise<FalRunResult> {
  const { signal, resume, onJob } = hooks;
  const timeoutMs = hooks.timeoutMs ?? DEFAULT_TIMEOUT_MS[outputType];

  throwIfAborted(signal);

  const waitFor = async (job: FalJob): Promise<FalOutcome> => {
    try {
      const status = await pollUntilFinished<FalStatus>({
        label: LABEL,
        check: () => invoke<FalStatus>('fal_status', { statusUrl: job.statusUrl }),
        isFinished: (current) => FINISHED_STATES.has(stateOf(current)),
        cancel: () => cancelQuietly(job),
        timeoutMs,
        timeoutMessage: `fal.ai request timed out after ${Math.round(timeoutMs / 1000)}s`,
        signal,
      });
      const outcome: FalOutcome =
        stateOf(status) === 'COMPLETED'
          ? {
              result: await fetchResult(
                LABEL,
                () => invoke<unknown>('fal_result', { responseUrl: job.responseUrl }),
                signal
              ),
            }
          : { failure: typeof status.error === 'string' ? status.error : 'fal.ai request failed' };
      onJob?.(null);
      return outcome;
    } catch (error) {
      if (!canPickUpLater(error)) onJob?.(null);
      throw error;
    }
  };

  if (resume?.provider === 'fal') {
    const earlier = await resumeEarlier(() => waitFor(resume));
    if (earlier && 'result' in earlier && earlier.result) {
      return { id: resume.id, result: earlier.result };
    }
  }

  const handle = await submitWithRetry(
    () => invoke<FalQueueHandle>('fal_submit', { model, input }),
    signal
  );
  const { requestId, statusUrl, responseUrl, cancelUrl } = handle;
  const job: FalJob = {
    provider: 'fal',
    id: requestId,
    startedAt: Date.now(),
    statusUrl,
    responseUrl,
    cancelUrl,
  };
  onJob?.(job);

  const outcome = await waitFor(job);
  if ('failure' in outcome) throw new Error(outcome.failure);
  return { id: requestId, result: outcome.result };
}
