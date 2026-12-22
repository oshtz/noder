/**
 * Replicate predictions: create, poll, cancel.
 */

import { invoke } from '@tauri-apps/api/core';
import { throwIfAborted } from '../errors';
import { logger } from '../../utils/logger';
import type { OutputDataType, RemoteJob, RunHooks } from '../types';
import {
  DEFAULT_TIMEOUT_MS,
  canPickUpLater,
  pollUntilFinished,
  resumeEarlier,
  submitWithRetry,
} from './remoteJob';

interface Prediction {
  id: string;
  status: string;
  output?: unknown;
  error?: string | null;
}

const LABEL = 'Replicate';
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'canceled']);
const isFinished = (prediction: Prediction): boolean => TERMINAL_STATUSES.has(prediction.status);

async function cancelQuietly(predictionId: string): Promise<void> {
  try {
    await invoke('replicate_cancel_prediction', { predictionId });
  } catch (error) {
    logger.warn(`[Replicate] Failed to cancel prediction ${predictionId}:`, error);
  }
}

export interface ReplicateRunResult {
  id: string;
  output: unknown;
}

export async function runReplicatePrediction(
  model: string,
  input: Record<string, unknown>,
  outputType: OutputDataType,
  hooks: RunHooks = {}
): Promise<ReplicateRunResult> {
  const { signal, resume, onJob } = hooks;
  const timeoutMs = hooks.timeoutMs ?? DEFAULT_TIMEOUT_MS[outputType];

  throwIfAborted(signal);

  const waitFor = async (predictionId: string, initial?: Prediction): Promise<Prediction> => {
    try {
      const prediction = await pollUntilFinished<Prediction>({
        label: LABEL,
        initial,
        check: () => invoke<Prediction>('replicate_get_prediction', { predictionId }),
        isFinished,
        cancel: () => cancelQuietly(predictionId),
        timeoutMs,
        timeoutMessage: `Prediction timed out after ${Math.round(timeoutMs / 1000)}s`,
        signal,
      });
      onJob?.(null);
      return prediction;
    } catch (error) {
      if (!canPickUpLater(error)) onJob?.(null);
      throw error;
    }
  };

  if (resume?.provider === 'replicate') {
    const earlier = await resumeEarlier(() => waitFor(resume.id));
    // Without an output it failed, was cancelled, or its files are gone by now.
    if (earlier?.status === 'succeeded' && earlier.output) {
      return { id: resume.id, output: earlier.output };
    }
  }

  const created = await submitWithRetry(
    () => invoke<Prediction>('replicate_create_prediction', { model, input }),
    signal
  );
  const job: RemoteJob = { provider: 'replicate', id: created.id, startedAt: Date.now() };
  if (!isFinished(created)) onJob?.(job);
  const prediction = await waitFor(created.id, created);

  if (prediction.status === 'succeeded') {
    return { id: created.id, output: prediction.output };
  }
  if (prediction.status === 'canceled') {
    throw new Error('Prediction was canceled');
  }
  throw new Error(prediction.error || 'Prediction failed');
}
