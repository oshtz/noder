import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useRunPreview } from './useRunPreview';
import { previewWorkflow } from '../utils/workflowExecutor';
import { emptyPreview, type RunPreview } from '../engine/runPreview';

vi.mock('../utils/workflowExecutor', () => ({ previewWorkflow: vi.fn() }));
const scope = { nodes: [], edges: [] };
it('ignores late results after cancellation and blocks confirmation while loading or invalid', async () => {
  let finish!: (preview: RunPreview) => void;
  vi.mocked(previewWorkflow)
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    )
    .mockRejectedValueOnce(new Error('Missing file'));
  const { result } = renderHook(() => useRunPreview());
  let review!: Promise<boolean>;
  act(() => {
    review = result.current.reviewRun(scope, 'First');
  });
  expect(result.current.dialog.loading).toBe(true);
  act(() => result.current.dialog.onConfirm());
  act(() => result.current.dialog.onCancel());
  expect(await review).toBe(false);
  await act(async () => {
    review = result.current.reviewRun(scope, 'Second');
  });
  await act(async () => finish(emptyPreview('First')));
  expect(result.current.dialog.preview?.errors).toEqual(['Missing file']);
  act(() => result.current.dialog.onConfirm());
  expect(result.current.dialog.preview?.title).toBe('Second');
  act(() => result.current.dialog.onCancel());
  expect(await review).toBe(false);
});

it('only confirms the current workflow and closes on workflow change', async () => {
  vi.mocked(previewWorkflow).mockResolvedValue(emptyPreview('Run'));
  const { result, rerender } = renderHook((id) => useRunPreview(id), { initialProps: 'first' });
  let review!: Promise<boolean>;
  await act(async () => {
    review = result.current.reviewRun(scope, 'Run');
  });
  rerender('second');
  expect(await review).toBe(false);
  expect(result.current.dialog.preview).toBeNull();
  await act(async () => {
    review = result.current.reviewRun(scope, 'Run');
  });
  act(() => result.current.dialog.onConfirm());
  expect(await review).toBe(true);
});
