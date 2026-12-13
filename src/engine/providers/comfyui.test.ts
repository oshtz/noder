import { invoke } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { runComfyRequest } from './comfyui';

const server = 'http://gpu.invalid:8188';
const graph = { '9': { class_type: 'SaveImage', inputs: { images: ['8', 0] } } };
const request = {
  mode: 'comfyui',
  provider: 'comfyui',
  model: 'photo.json',
  server,
  graph,
  outputId: '9',
  prompt: '',
  outputType: 'image',
} as const;
const ipc = vi.mocked(invoke);

afterEach(() => {
  vi.useRealTimers();
  ipc.mockReset();
});

it('submits once and polls only its selected image output', async () => {
  vi.useFakeTimers();
  ipc
    .mockResolvedValueOnce('job')
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(['/a.png', '/b.png']);
  const result = runComfyRequest(request, {});
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toEqual({ id: 'job', values: ['/a.png', '/b.png'] });
  expect(ipc.mock.calls).toEqual([
    ['comfyui_submit', { server, prompt: graph }],
    ['comfyui_result', { server, promptId: 'job', outputId: '9' }],
    ['comfyui_result', { server, promptId: 'job', outputId: '9' }],
  ]);
});

it('does nothing without a configured server', async () => {
  await expect(runComfyRequest({ ...request, server: '' }, {})).rejects.toThrow(/Settings/);
  expect(ipc).not.toHaveBeenCalled();
});

it('removes only its queued job even when the ID arrives after Stop', async () => {
  const controller = new AbortController();
  let complete!: (id: string) => void;
  ipc
    .mockReturnValueOnce(
      new Promise<string>((resolve) => {
        complete = resolve;
      })
    )
    .mockResolvedValueOnce(null);
  const result = runComfyRequest(request, { signal: controller.signal });
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  complete('job');
  await vi.waitFor(() =>
    expect(ipc).toHaveBeenLastCalledWith('comfyui_cancel', { server, promptId: 'job' })
  );
  expect(ipc).toHaveBeenCalledTimes(2);
});
