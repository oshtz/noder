import { getCachedFalPricing } from '../utils/falModelCache';
import type { PreparedRequest } from './types';

interface PlannedNode {
  requests: PreparedRequest[];
  local: number;
  lastRunDurationMs?: number;
  uncertain?: boolean;
}

function cost(request: PreparedRequest): number | null {
  if (request.provider === 'ollama' || request.provider === 'lmstudio') return 0;
  if (request.mode !== 'prediction') return null;

  const { input, model } = request;
  const count = Number(input.num_images ?? input.num_outputs ?? input.max_images ?? 1);
  if (!Number.isSafeInteger(count) || count < 1) return null;
  const seconds = Number(String(input.duration).replace(/s$/, ''));
  const timed = Number.isFinite(seconds) && seconds > 0;

  if (request.provider === 'fal') {
    const pricing = getCachedFalPricing(model);
    const rate = pricing?.per_unit_price;
    if (pricing?.base_price || typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) {
      return null;
    }
    switch (pricing.unit) {
      case 'request':
        return rate;
      case 'image':
        return rate * count;
      case 'second':
        return timed ? rate * seconds * count : null;
      default:
        return null;
    }
  }

  // Approximate Replicate template rates recorded in workflowTemplates.ts (Dec 2026).
  switch (model) {
    case 'google/nano-banana-2.1':
      return 0.03 * count;
    case 'prunaai/p-image':
    case 'prunaai/p-image-upscale':
      return 0.005 * count;
    case 'prunaai/p-video':
      return input.draft === true && timed ? 0.005 * seconds * count : null;
    default:
      return null;
  }
}

// Only report complete totals. A node's elapsed time already includes parallel list items.
export function estimateRun(layers: PlannedNode[][]): {
  costUsd: number | null;
  durationMs: number | null;
} {
  let costUsd: number | null = 0;
  let durationMs: number | null = 0;
  for (const layer of layers) {
    let longest = 0;
    for (const { requests, local, lastRunDurationMs = 0, uncertain } of layer) {
      if (uncertain) return { costUsd: null, durationMs: null };
      if (!requests.length && !local) continue;
      if (Number.isFinite(lastRunDurationMs) && lastRunDurationMs > 0) {
        longest = Math.max(longest, lastRunDurationMs);
      } else {
        durationMs = null;
      }
      for (const request of requests) {
        const amount = cost(request);
        costUsd = costUsd === null || amount === null ? null : costUsd + amount;
      }
    }
    if (durationMs !== null) durationMs += longest;
  }
  return { costUsd, durationMs };
}
