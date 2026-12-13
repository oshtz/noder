import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { RunPreviewDialog, type RunPreview } from './RunPreviewDialog';

const preview: RunPreview = {
  title: 'Run preview',
  rows: [
    {
      id: 'a',
      name: 'Frames',
      model: 'flux',
      provider: 'Replicate',
      cached: 9,
      generate: 3,
      local: 0,
      detail: 'Shots 3, 4 and 8',
    },
    { id: 'b', name: 'Trim', cached: 0, generate: 0, local: 2 },
  ],
  errors: [],
  warnings: ['Input will be resized'],
  uploads: [{ path: '/tmp/frame.png', provider: 'Replicate' }],
  costUsd: 0.015,
  durationMs: 65000,
};

describe('RunPreviewDialog', () => {
  it('keeps the same dialog open while checking, with only Cancel available', () => {
    const props = { onCancel: vi.fn(), onConfirm: vi.fn(), preview };
    const dialog = render(<RunPreviewDialog loading {...props} />);
    const panel = screen.getByRole('dialog');
    expect(screen.getByRole('status')).toHaveTextContent('Checking workflow…');
    expect(screen.queryByRole('button', { name: 'Run' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    dialog.rerender(<RunPreviewDialog {...props} />);
    expect(screen.getByRole('dialog')).toBe(panel);
    expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled();
  });

  it('shows counts, uploads and estimates and only runs on confirmation', () => {
    const onConfirm = vi.fn();
    const props = { onConfirm, onCancel: vi.fn() };
    const dialog = render(<RunPreviewDialog preview={null} {...props} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    dialog.rerender(<RunPreviewDialog preview={preview} {...props} />);
    const panel = screen.getByRole('dialog', { name: 'Run preview' });
    const counts = panel.querySelector('header');
    expect(counts).toHaveTextContent('9 cached');
    expect(counts).toHaveTextContent('3 generations');
    expect(counts).toHaveTextContent('2 local operations');
    expect(panel).toHaveTextContent('Input will be resized');
    expect(panel).toHaveTextContent('/tmp/frame.png→ Replicate');
    expect(panel).toHaveTextContent('Replicate · flux');
    expect(panel).toHaveTextContent('Shots 3, 4 and 8');
    expect(panel).toHaveTextContent('$0.015');
    expect(panel).toHaveTextContent('1m 5s');
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getByRole('button', { name: 'Run' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('labels uncertain rows, distinguishes unknown values from zero and blocks invalid runs', () => {
    const onConfirm = vi.fn();
    render(
      <RunPreviewDialog
        preview={{
          ...preview,
          rows: [{ ...preview.rows[0], uncertain: true }],
          costUsd: null,
          durationMs: 0,
          errors: ['Missing API key'],
        }}
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />
    );
    expect(screen.getByText('Estimated')).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.getByText('0s')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Missing API key');
    const run = screen.getByRole('button', { name: 'Run' });
    expect(run).toBeDisabled();
    fireEvent.click(run);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('contains canvas shortcuts and handles native Escape cancellation, backdrop and Cancel', () => {
    const onCancel = vi.fn();
    const canvas = vi.fn();
    render(<RunPreviewDialog preview={preview} onConfirm={vi.fn()} onCancel={onCancel} />);
    const panel = screen.getByRole('dialog');
    window.addEventListener('keydown', canvas);
    fireEvent.keyDown(panel, { key: 'Enter', metaKey: true });
    window.removeEventListener('keydown', canvas);
    expect(canvas).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Frames'));
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent(panel, new Event('cancel', { cancelable: true }));
    fireEvent.click(panel);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(3);
  });
});
