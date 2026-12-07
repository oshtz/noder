import { Suspense } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHUNK_RELOAD_KEY, isChunkLoadError, lazyWithRetry } from './lazyWithRetry';

const Panel = (): JSX.Element => <p>Gallery</p>;
const loaded = { default: Panel };
const chunkError = (): Error => new TypeError('Importing a module script failed.');

const show = (Component: React.ComponentType): void => {
  render(
    <Suspense fallback={<p>Loading</p>}>
      <Component />
    </Suspense>
  );
};

afterEach(() => sessionStorage.clear());

describe('isChunkLoadError', () => {
  it('recognises how WebKit, Chromium and Firefox report a file that would not load', () => {
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(
      isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /src/a.tsx'))
    ).toBe(true);
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
  });
});

describe('lazyWithRetry', () => {
  it('shows the part once it loads on the second try, without reloading', async () => {
    const factory = vi.fn().mockRejectedValueOnce(chunkError()).mockResolvedValue(loaded);
    const reload = vi.fn();

    show(lazyWithRetry(factory, reload));

    expect(await screen.findByText('Gallery')).toBeInTheDocument();
    expect(factory).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads the page when the file still will not load', async () => {
    const factory = vi.fn().mockRejectedValue(chunkError());
    const reload = vi.fn();

    show(lazyWithRetry(factory, reload));

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).not.toBeNull();
  });

  it('does not reload again right after a reload: the error is shown instead', async () => {
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
    const factory = vi.fn().mockRejectedValue(chunkError());
    const reload = vi.fn();
    const Lazy = lazyWithRetry(factory, reload);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { default: ErrorBoundary } = await import('../components/ErrorBoundary');
    render(
      <ErrorBoundary>
        <Suspense fallback={<p>Loading</p>}>
          <Lazy />
        </Suspense>
      </ErrorBoundary>
    );

    expect(await screen.findByText(/Importing a module script failed/)).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('passes other errors through at once', async () => {
    const factory = vi.fn().mockRejectedValue(new Error('broken module'));
    const reload = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { default: ErrorBoundary } = await import('../components/ErrorBoundary');
    const Lazy = lazyWithRetry(factory, reload);

    render(
      <ErrorBoundary>
        <Suspense fallback={<p>Loading</p>}>
          <Lazy />
        </Suspense>
      </ErrorBoundary>
    );

    expect(await screen.findByText(/broken module/)).toBeInTheDocument();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
