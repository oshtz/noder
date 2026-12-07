/**
 * fal.ai queue requests: submit, poll, fetch result, cancel.
 */

import { invoke } from '@tauri-apps/api/core';
import { abortableDelay, isAbortError, throwIfAborted } from '../errors';
import { logger } from '../../utils/logger';
import { DEFAULT_TIMEOUT_MS, pollDelayMs } from './replicate';
import type { OutputDataType, RunHooks } from '../types';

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

async function cancelQuietly(handle: FalQueueHandle): Promise<void> {
  try {
    await invoke('fal_cancel', { cancelUrl: handle.cancelUrl });
  } catch (error) {
    logger.warn(`[fal] Failed to cancel request ${handle.requestId}:`, error);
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
  const { signal } = hooks;
  const timeoutMs = hooks.timeoutMs ?? DEFAULT_TIMEOUT_MS[outputType];

  throwIfAborted(signal);

  const handle = await invoke<FalQueueHandle>('fal_submit', { model, input });
  const startedAt = Date.now();

  try {
    for (;;) {
      const status = await invoke<FalStatus>('fal_status', { statusUrl: handle.statusUrl });
      const state = String(status?.status || '').toUpperCase();
      if (state === 'COMPLETED') break;
      if (state === 'FAILED' || state === 'ERROR') {
        throw new Error(typeof status.error === 'string' ? status.error : 'fal.ai request failed');
      }

      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= timeoutMs) {
        await cancelQuietly(handle);
        throw new Error(`fal.ai request timed out after ${Math.round(timeoutMs / 1000)}s`);
      }
      await abortableDelay(pollDelayMs(elapsedMs), signal);
    }
  } catch (error) {
    if (isAbortError(error)) await cancelQuietly(handle);
    throw error;
  }

  const result = await invoke<unknown>('fal_result', { responseUrl: handle.responseUrl });
  return { id: handle.requestId, result };
}
