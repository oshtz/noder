import { describe, expect, it, vi } from 'vitest';
import { clearFalCache, getImageModels } from '../utils/falModelCache';
import { listImageModels } from '../api/fal';
import { estimateRun } from './runEstimates';
import type { PreparedRequest } from './types';

vi.mock('../api/fal', () => ({ listImageModels: vi.fn() }));

const frame: PreparedRequest = {
  mode: 'prediction',
  provider: 'replicate',
  model: 'prunaai/p-image',
  outputType: 'image',
  input: {},
};

describe('estimateRun', () => {
  it('counts each generated image and draft second, overlapping parallel nodes', () => {
    const clip: PreparedRequest = {
      ...frame,
      outputType: 'video',
      model: 'prunaai/p-video',
      input: { draft: true, duration: '5s' },
    };
    const estimate = estimateRun([
      [
        {
          requests: [frame, { ...frame, input: { num_outputs: 3 } }],
          local: 0,
          lastRunDurationMs: 400,
        },
        { requests: [], local: 2, lastRunDurationMs: 600 },
      ],
      [
        { requests: [clip], local: 0, lastRunDurationMs: 900 },
        { requests: [], local: 0, lastRunDurationMs: 4000 },
      ],
    ]);
    expect(estimate.costUsd).toBeCloseTo(0.045);
    expect(estimate.durationMs).toBe(1500);
  });

  it('does not mistake partial rates or uncertain counts for totals', () => {
    expect(
      estimateRun([
        [
          {
            requests: [frame, { ...frame, model: 'prunaai/p-video' }],
            local: 0,
            lastRunDurationMs: 140,
          },
        ],
      ])
    ).toEqual({ costUsd: null, durationMs: 140 });
    expect(
      estimateRun([[{ requests: [frame], local: 0, lastRunDurationMs: 140, uncertain: true }]])
    ).toEqual({ costUsd: null, durationMs: null });
  });

  it('accounts for fully cached runs and local models with no timing history', () => {
    expect(estimateRun([[{ requests: [], local: 0 }]])).toEqual({ costUsd: 0, durationMs: 0 });
    const local: PreparedRequest = {
      mode: 'chat',
      provider: 'ollama',
      model: 'local',
      chat: { messages: [] },
      outputType: 'text',
    };
    expect(estimateRun([[{ requests: [local], local: 0 }]])).toEqual({
      costUsd: 0,
      durationMs: null,
    });
  });

  it('uses cached fal image pricing without a network refresh', async () => {
    const model = 'fal-ai/test';
    const planned = [
      [
        {
          requests: [{ ...frame, provider: 'fal' as const, model, input: { num_images: 2 } }],
          local: 0,
        },
      ],
    ];
    clearFalCache();
    expect(estimateRun(planned).costUsd).toBeNull();
    expect(listImageModels).not.toHaveBeenCalled();
    vi.mocked(listImageModels).mockResolvedValue([
      { endpoint_id: model, pricing: { unit: 'image', per_unit_price: 0.02 } },
    ]);
    await getImageModels();
    expect(estimateRun(planned).costUsd).toBe(0.04);
    expect(listImageModels).toHaveBeenCalledTimes(1);
    clearFalCache();
  });
});
