import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import { logger } from './logger';

/** When the page last reloaded to recover a part of the app that would not load. */
export const CHUNK_RELOAD_KEY = 'noder-chunk-reload-at';
const RELOAD_COOLDOWN_MS = 30_000;

/**
 * How browsers word "a lazily loaded file could not be fetched": WebKit (the
 * macOS app), Chromium and Firefox.
 */
export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Unable to preload CSS/i.test(
    message
  );
}

/**
 * `React.lazy` that survives a part of the app failing to load. React keeps
 * a failed import for good, so a "Try again" button can never recover it.
 * This tries once more, then reloads the page to fetch fresh files: after the
 * app's files change (an update, or editing during development) the old ones
 * are gone. The open workflow is saved before the page unloads. It reloads at
 * most once in 30 seconds, so a file that is really missing shows its error
 * instead of reloading in a loop.
 */
export function lazyWithRetry<T extends ComponentType<never>>(
  factory: () => Promise<{ default: T }>,
  reload: () => void = () => window.location.reload()
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await factory();
    } catch (firstError) {
      if (!isChunkLoadError(firstError)) throw firstError;
      try {
        return await factory();
      } catch (error) {
        const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || 0);
        if (Date.now() - last > RELOAD_COOLDOWN_MS) {
          logger.warn('A part of the app failed to load; reloading to fetch it again.', error);
          sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
          reload();
          // Never settles: the page is going away.
          return new Promise<{ default: T }>(() => {});
        }
        throw error;
      }
    }
  });
}
