/**
 * Turning raw provider output into a flat list of values.
 */

import type { OutputDataType } from './types';

const isUrlLike = (value: string): boolean => /^(https?:|data:|blob:)/i.test(value);

/**
 * Normalise a Replicate-style output (string, array, or object) into values.
 * Text outputs are streamed token arrays, so they are joined into one string;
 * media outputs keep one entry per file.
 */
export function extractOutputValues(output: unknown, type: OutputDataType): string[] {
  if (type === 'text') {
    if (output == null) return [];
    if (typeof output === 'string') return [output];
    if (Array.isArray(output)) {
      return [
        output.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(''),
      ];
    }
    return [JSON.stringify(output)];
  }

  const values: string[] = [];
  const visit = (value: unknown, named = false): void => {
    if (typeof value === 'string') {
      // Inside a keyed object only links count: other fields are captions, seeds, logs.
      if (value && (!named || /^(https?:|data:)/i.test(value))) values.push(value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => visit(item, named));
    } else if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      if (typeof record.url === 'string' && record.url) {
        values.push(record.url);
      } else {
        // Some models key their files by name: { audio: "https://…" }.
        Object.values(record).forEach((item) => visit(item, true));
      }
    }
  };
  visit(output);

  if (values.length === 0) {
    throw new Error('Unexpected output format');
  }
  return values;
}

const FAL_KEYS: Record<OutputDataType, string[]> = {
  image: ['images', 'image', 'output'],
  video: ['video', 'videos', 'video_url', 'output'],
  audio: ['audio', 'audio_file', 'audio_url', 'audios', 'output'],
  text: ['output', 'text', 'response'],
};

/**
 * fal.ai results are model-specific objects such as `{ images: [{ url }] }`,
 * `{ video: { url } }` or `{ audio_file: { url } }`.
 */
export function extractFalOutputValues(result: unknown, type: OutputDataType): string[] {
  const record = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;

  if (type === 'text') {
    for (const key of FAL_KEYS.text) {
      const value = record[key];
      if (typeof value === 'string' && value) return [value];
    }
    return [JSON.stringify(result)];
  }

  const collect = (value: unknown, out: string[]): void => {
    if (typeof value === 'string') {
      if (isUrlLike(value)) out.push(value);
    } else if (Array.isArray(value)) {
      value.forEach((item) => collect(item, out));
    } else if (value && typeof value === 'object') {
      const inner = value as Record<string, unknown>;
      if (typeof inner.url === 'string') out.push(inner.url);
    }
  };

  for (const key of FAL_KEYS[type]) {
    const found: string[] = [];
    collect(record[key], found);
    if (found.length > 0) return found;
  }

  // Unknown shape: take any file-like object anywhere in the result.
  const found: string[] = [];
  const deepScan = (value: unknown, depth: number): void => {
    if (depth > 4 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach((item) => deepScan(item, depth + 1));
      return;
    }
    const inner = value as Record<string, unknown>;
    if (typeof inner.url === 'string' && isUrlLike(inner.url)) {
      found.push(inner.url);
      return;
    }
    Object.values(inner).forEach((item) => deepScan(item, depth + 1));
  };
  deepScan(result, 0);

  if (found.length === 0) {
    throw new Error('fal.ai returned no output files');
  }
  return found;
}
