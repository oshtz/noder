import { invoke } from '@tauri-apps/api/core';
import { isLikelyExpired } from './cache';
import { publishLocalFile } from './localMedia';
import type { OutputDataType, PreparedRequest } from './types';
import type { ToolJob } from './tools';

type MediaType = Exclude<OutputDataType, 'text'>;

/**
 * Keep original URLs in request hashes. Resolve a saved copy only when an
 * uncached consumer actually needs to read the bytes.
 */
export function savedMedia(findCopies?: (urls: string[]) => Promise<Record<string, string>>) {
  const copies = new Map<string, { path: string; type: MediaType }>();

  async function missing(
    type: OutputDataType,
    values: string[],
    times: unknown[],
    local = false
  ): Promise<Set<string>> {
    if (type === 'text') return new Set();
    const candidates = values.filter((value, i) =>
      local ? !!value : isLikelyExpired([value], times[i])
    );
    const unavailable = new Set(candidates);
    if (!candidates.length || !findCopies) return unavailable;

    // Only use paths recorded by this machine's gallery. An imported workflow
    // cannot nominate arbitrary local files to upload.
    const files = await findCopies(candidates);
    const urls = candidates.filter((url) =>
      local ? files[url] === url : files[url] && !/^(https?:|data:)/i.test(files[url])
    );
    if (urls.length) {
      const flags = await invoke<boolean[]>('media_files_exist', {
        paths: urls.map((url) => files[url]),
      });
      urls.forEach((url, i) => {
        if (flags[i] === true) {
          unavailable.delete(url);
          copies.set(url, { path: files[url], type });
        }
      });
    }
    return unavailable;
  }

  async function resolve<T extends PreparedRequest | ToolJob>(request: T): Promise<T> {
    if (!copies.size || ('mode' in request && request.mode === 'comfyui')) return request;
    const replacements = new Map<string, Promise<string>>();
    async function replace(url: string): Promise<string> {
      const copy = copies.get(url);
      if (!copy) return url;
      if ('command' in request) return copy.path;
      const replicate = request.provider === 'replicate';
      const file = await publishLocalFile(copy.path, copy.type, {
        replicate,
        portable: !replicate,
      });
      const value = file.portableValue || file.value;
      if (!/^(https?:|data:)/i.test(value)) {
        throw new Error('Could not read the saved media. Check the file and try again.');
      }
      return value;
    }
    async function visit(value: unknown): Promise<unknown> {
      if (typeof value === 'string' && copies.has(value)) {
        if (!replacements.has(value)) replacements.set(value, replace(value));
        return replacements.get(value);
      }
      if (Array.isArray(value)) return Promise.all(value.map(visit));
      if (value && typeof value === 'object') {
        return Object.fromEntries(
          await Promise.all(
            Object.entries(value).map(async ([key, item]) => [key, await visit(item)])
          )
        );
      }
      return value;
    }
    return (await visit(request)) as T;
  }

  function registerImage(path: string) {
    copies.set(path, { path, type: 'image' });
  }

  return {
    missing,
    resolve,
    registerImage,
    localPath: (url: string) => copies.get(url)?.path ?? url,
  };
}
