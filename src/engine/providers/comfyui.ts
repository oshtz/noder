import { invoke } from '../../types/tauri';
import { abortableDelay, raceWithAbort, throwIfAborted } from '../errors';
import type { PreparedRequest, ProviderResult, RunHooks } from '../types';

export async function runComfyRequest(
  { server, graph, outputId }: Extract<PreparedRequest, { mode: 'comfyui' }>,
  hooks: RunHooks
): Promise<ProviderResult> {
  throwIfAborted(hooks.signal);
  if (!server) throw new Error('Add the ComfyUI server URL in Settings.');

  const controller = new AbortController();
  const cancel = () => controller.abort();
  hooks.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, hooks.timeoutMs ?? 30 * 60 * 1000);
  const { signal } = controller;
  const submission = invoke('comfyui_submit', { server, prompt: graph });
  try {
    const promptId = await raceWithAbort(submission, signal);
    while (true) {
      throwIfAborted(signal);
      const values = await raceWithAbort(
        invoke('comfyui_result', { server, promptId, outputId }),
        signal
      );
      if (values) return { id: promptId, values };
      await abortableDelay(1000, signal);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    // The queue ID may arrive after Stop. Never interrupt the server's active job.
    void submission
      .then((promptId) => invoke('comfyui_cancel', { server, promptId }))
      .catch(() => {});
    throwIfAborted(hooks.signal);
    throw new Error('ComfyUI timed out. Check the server queue before retrying.');
  } finally {
    clearTimeout(timer);
    hooks.signal?.removeEventListener('abort', cancel);
  }
}
