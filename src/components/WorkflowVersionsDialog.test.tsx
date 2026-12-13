import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { WorkflowVersionsDialog } from './WorkflowVersionsDialog';

const earlier = { versionId: 'a', savedAt: 1700000000000, nodeCount: 1, edgeCount: 0 };
const later = { versionId: 'b', savedAt: 1710000000000, nodeCount: 2, edgeCount: 1 };
const props = () => ({
  workflowName: 'Storyboard',
  versions: [earlier, later],
  saving: false,
  error: null,
  onClose: vi.fn(),
  onRestore: vi.fn(),
});

it('distinguishes loading, no earlier saves and failure', () => {
  const options = props();
  const view = render(<WorkflowVersionsDialog {...options} versions={null} />);
  expect(screen.getByRole('dialog', { name: 'Version history' })).toHaveTextContent('Storyboard');
  expect(screen.getByRole('status')).toHaveTextContent('Loading versions');
  view.rerender(<WorkflowVersionsDialog {...options} versions={[]} />);
  expect(screen.getByText(/No earlier versions/)).toBeInTheDocument();
  view.rerender(
    <WorkflowVersionsDialog {...options} versions={null} error="Cannot read history" />
  );
  expect(screen.getByRole('alert')).toHaveTextContent('Cannot read history');
  expect(screen.queryByRole('status')).toBeNull();
});

it('orders saves newest first and restores only the confirmed version', () => {
  const options = props();
  render(<WorkflowVersionsDialog {...options} />);
  const rows = screen.getAllByRole('listitem');
  const first = within(rows[0]!);
  const second = within(rows[1]!);
  expect(rows[0]).toHaveTextContent('2 nodes · 1 connection');
  expect(rows[1]).toHaveTextContent('1 node · 0 connections');
  expect(rows[0]?.querySelector('time')).toHaveAttribute(
    'datetime',
    new Date(later.savedAt).toISOString()
  );
  fireEvent.click(first.getByRole('button'));
  expect(first.getByRole('status')).toHaveTextContent('current canvas will be saved first');
  fireEvent.click(first.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('status')).toBeNull();
  expect(options.onRestore).not.toHaveBeenCalled();
  fireEvent.click(second.getByRole('button'));
  fireEvent.click(second.getByRole('button', { name: 'Confirm restore' }));
  expect(options.onRestore).toHaveBeenCalledExactlyOnceWith(earlier);
});

it('blocks closing and duplicate restores until saving finishes', () => {
  const options = props();
  const view = render(<WorkflowVersionsDialog {...options} />);
  fireEvent.click(screen.getAllByRole('button', { name: /Restore version/ })[0]!);
  view.rerender(<WorkflowVersionsDialog {...options} saving />);
  const dialog = screen.getByRole('dialog');
  expect(screen.getByRole('status')).toHaveTextContent('Restoring');
  for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
  fireEvent.click(dialog);
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(options.onClose).not.toHaveBeenCalled();
  view.rerender(<WorkflowVersionsDialog {...options} error="Save failed" />);
  expect(screen.getByRole('alert')).toHaveTextContent('Save failed');
  expect(screen.getByRole('button', { name: 'Confirm restore' })).toBeEnabled();
  fireEvent.click(screen.getByText('Storyboard'));
  expect(options.onClose).not.toHaveBeenCalled();
  fireEvent.click(dialog);
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(options.onClose).toHaveBeenCalledTimes(3);
});
