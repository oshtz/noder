import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OutputGallery } from '../OutputGallery';
import type { Database, Output } from './types';

function galleryDatabase(rows: Output[]) {
  return {
    isInitialized: true,
    getOutputs: vi.fn<Database['getOutputs']>(async ({ limit, offset, pinnedOnly }) =>
      rows.filter((row) => !pinnedOnly || row.pinned).slice(offset, offset + limit)
    ),
    setOutputPinned: vi.fn(async (id: number, pinned: boolean) => {
      const row = rows.find((item) => Number(item.id) === id);
      if (row) row.pinned = Number(pinned);
    }),
    deleteOutput: vi.fn(),
  };
}

const textRow = (id: number, pinned = 0): Output => ({
  id: String(id),
  type: 'text',
  value: 'Output ' + id,
  pinned,
});

describe('OutputGallery', () => {
  it('pins a saved output, refreshes on reopen, and lets users exit an empty pinned view', async () => {
    const database = galleryDatabase([textRow(42)]);
    const outputs = [textRow(42)];
    const gallery = render(<OutputGallery database={database} outputs={outputs} />);
    await waitFor(() => expect(screen.getByText('Pin')).toBeEnabled());
    fireEvent.click(screen.getByText('Pin'));
    expect(database.setOutputPinned).toHaveBeenCalledWith(42, true);
    await screen.findByText('Unpin');
    gallery.unmount();

    render(<OutputGallery database={database} outputs={outputs} />);
    await screen.findByText('Unpin');
    fireEvent.click(screen.getByText('Pinned'));
    fireEvent.click(await screen.findByText('Unpin'));
    expect(database.setOutputPinned).toHaveBeenCalledWith(42, false);
    await screen.findByText('No pinned outputs yet');
    fireEvent.click(screen.getByText('Pinned'));
    await screen.findByText('Pin');
  });

  it('queries pins before pagination and accounts for unpins in the next offset', async () => {
    const rows = Array.from({ length: 41 }, (_, i) => textRow(i + 1, Number(i >= 20)));
    const database = galleryDatabase(rows);
    render(<OutputGallery database={database} />);
    await screen.findByText('Output 1');
    fireEvent.click(screen.getByText('Pinned'));
    await screen.findByText('Output 21');
    expect(database.getOutputs).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 0,
      pinnedOnly: true,
    });
    fireEvent.click(screen.getByText('Unpin'));
    await screen.findByText('Output 22');
    fireEvent.click(screen.getByTitle('Load more outputs'));
    expect(database.getOutputs).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 19,
      pinnedOnly: true,
    });
    await screen.findByText('1 / 20');
    expect(screen.queryByTitle('Load more outputs')).toBeNull();
  });

  it('passes only the selected recipe to Create variation and hides Pin for unsaved results', async () => {
    const variation = vi.fn();
    const recipeRow = { ...textRow(8, 1), recipe: '{"model":"example"}' };
    const database = galleryDatabase([textRow(7), recipeRow]);
    render(
      <OutputGallery
        outputs={[{ type: 'text', value: 'Unsaved' }]}
        database={database}
        onCreateVariation={variation}
      />
    );
    await screen.findByText('1 / 3');
    expect(screen.queryByText('Pin')).toBeNull();
    expect(screen.queryByText('Create variation')).toBeNull();
    fireEvent.click(screen.getByText('Pinned'));
    fireEvent.click(await screen.findByText('Create variation'));
    expect(variation).toHaveBeenCalledWith(recipeRow);
  });
});
