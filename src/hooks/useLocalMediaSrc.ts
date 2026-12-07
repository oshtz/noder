/**
 * A source the webview can display for a media value.
 *
 * URLs are used as they are. A file on this machine is read into a data URL
 * (the app does not expose the file system to the webview).
 */

import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { logger } from '../utils/logger';

const MAX_CACHED = 12;
/** Videos make large data URLs: the cache also stops at about 120 MB of them. */
const MAX_CACHED_CHARS = 120_000_000;
const cache = new Map<string, string>();

export const isDisplayableUrl = (value: string): boolean => /^(https?:|data:|blob:)/i.test(value);

function remember(path: string, src: string): void {
  cache.delete(path);
  cache.set(path, src);
  // Data URLs are large: keep only the most recently shown files.
  let chars = 0;
  cache.forEach((cached) => {
    chars += cached.length;
  });
  // The file just shown is kept even when it alone is over the budget.
  while (cache.size > 1 && (cache.size > MAX_CACHED || chars > MAX_CACHED_CHARS)) {
    const oldest = cache.keys().next().value as string;
    chars -= cache.get(oldest)?.length ?? 0;
    cache.delete(oldest);
  }
}

/** Reads in progress: two views of one file share a read. */
const pending = new Map<string, Promise<string>>();

function readFile(path: string): Promise<string> {
  const inFlight = pending.get(path);
  if (inFlight) return inFlight;
  const read = invoke<string>('read_file_as_base64', { filePath: path })
    .then((src) => {
      remember(path, src);
      return src;
    })
    .finally(() => pending.delete(path));
  pending.set(path, read);
  return read;
}

export function clearLocalMediaCache(): void {
  cache.clear();
  pending.clear();
}

export interface LocalMediaSrc {
  src: string | null;
  isLoading: boolean;
  failed: boolean;
}

export function useLocalMediaSrc(value: string | null | undefined): LocalMediaSrc {
  const path = typeof value === 'string' && value ? value : null;
  const direct = path && isDisplayableUrl(path) ? path : null;
  const [loaded, setLoaded] = useState<{ path: string; src: string | null } | null>(null);

  useEffect(() => {
    if (!path || direct) return undefined;
    const cached = cache.get(path);
    if (cached) {
      // Showing a file again keeps it in the cache.
      remember(path, cached);
      setLoaded({ path, src: cached });
      return undefined;
    }

    let cancelled = false;
    readFile(path)
      .then((src) => {
        if (!cancelled) setLoaded({ path, src });
      })
      .catch((error) => {
        logger.warn(`[LocalMedia] Could not read ${path}:`, error);
        if (!cancelled) setLoaded({ path, src: null });
      });
    return () => {
      cancelled = true;
    };
  }, [path, direct]);

  if (!path) return { src: null, isLoading: false, failed: false };
  if (direct) return { src: direct, isLoading: false, failed: false };
  const current = loaded && loaded.path === path ? loaded : null;
  return {
    src: current?.src ?? null,
    isLoading: current === null,
    failed: current !== null && current.src === null,
  };
}

/**
 * A result's display source: its saved copy on this machine, or `fallback`
 * (the URL it was downloaded from) when the copy cannot be read.
 */
export function useMediaSrc(
  source: string | null | undefined,
  fallback?: string | null
): LocalMediaSrc {
  const media = useLocalMediaSrc(source);
  if (media.failed && fallback && fallback !== source && isDisplayableUrl(fallback)) {
    return { src: fallback, isLoading: false, failed: false };
  }
  return media;
}
