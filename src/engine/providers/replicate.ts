/**
 * Replicate predictions: create, poll, cancel.
 */

import { invoke } from '@tauri-apps/api/core';
import { abortableDelay, isAbortError, throwIfAborted } from '../errors';
import { logger } from '../../utils/logger';
import type { OutputDataType, RunHooks } from '../types';

interface Prediction {
  id: string;
  status: string;
  output?: unknown;
  error?: string | null;
}

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'canceled']);

/** How long each kind of generation may run before it is cancelled. */
export const DEFAULT_TIMEOUT_MS: Record<OutputDataType, number> = {
  text: 3 * 60_000,
  image: 5 * 60_000,
  audio: 6 * 60_000,
  video: 15 * 60_000,
};

/** Poll quickly at first, then back off for long-running jobs. */
export function pollDelayMs(elapsedMs: number): number {
  if (elapsedMs < 10_000) return 1000;
  if (elapsedMs < 60_000) return 2000;
  return 3000;
}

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
  const { signal } = hooks;
  const timeoutMs = hooks.timeoutMs ?? DEFAULT_TIMEOUT_MS[outputType];

  throwIfAborted(signal);

  let current = await invoke<Prediction>('replicate_create_prediction', { model, input });
  const predictionId = current.id;
  const startedAt = Date.now();

  try {
    while (!TERMINAL_STATUSES.has(current.status)) {
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= timeoutMs) {
        await cancelQuietly(predictionId);
        throw new Error(`Prediction timed out after ${Math.round(timeoutMs / 1000)}s`);
      }
      await abortableDelay(pollDelayMs(elapsedMs), signal);
      current = await invoke<Prediction>('replicate_get_prediction', { predictionId });
    }
  } catch (error) {
    // Stop paying for a prediction nobody is waiting for.
    if (isAbortError(error)) await cancelQuietly(predictionId);
    throw error;
  }

  if (current.status === 'succeeded') {
    return { id: predictionId, output: current.output };
  }
  if (current.status === 'canceled') {
    throw new Error('Prediction was canceled');
  }
  throw new Error(current.error || 'Prediction failed');
}
