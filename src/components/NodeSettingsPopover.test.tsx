import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { NodeSettingsPopover } from './NodeSettingsPopover';
import { useInspectorStore } from '../stores/useInspectorStore';

describe('NodeSettingsPopover', () => {
  let slot: HTMLElement;

  beforeEach(() => {
    slot = document.createElement('div');
    document.body.appendChild(slot);
    useInspectorStore.setState({ nodeId: null, slot: null });
    return () => slot.remove();
  });

  const renderSettings = (nodeId: string, isOpen = true) =>
    render(
      <NodeSettingsPopover nodeId={nodeId} isOpen={isOpen} title="Text Settings">
        <span>settings for {nodeId}</span>
      </NodeSettingsPopover>
    );

  it('renders nothing until the inspector is showing this node', () => {
    renderSettings('a');
    expect(screen.queryByText('settings for a')).toBeNull();

    act(() => useInspectorStore.setState({ nodeId: 'a', slot }));

    expect(slot).toContainElement(screen.getByText('settings for a'));
    expect(screen.getByRole('group', { name: 'Text Settings' })).toBeInTheDocument();
  });

  it('shows only the inspected node’s settings', () => {
    renderSettings('a');
    renderSettings('b');

    act(() => useInspectorStore.setState({ nodeId: 'b', slot }));

    expect(screen.queryByText('settings for a')).toBeNull();
    expect(slot).toContainElement(screen.getByText('settings for b'));
  });

  it('hides when the node is not selected or the inspector closes', () => {
    const { rerender } = renderSettings('a');
    act(() => useInspectorStore.setState({ nodeId: 'a', slot }));
    expect(screen.getByText('settings for a')).toBeInTheDocument();

    rerender(
      <NodeSettingsPopover nodeId="a" isOpen={false} title="Text Settings">
        <span>settings for a</span>
      </NodeSettingsPopover>
    );
    expect(screen.queryByText('settings for a')).toBeNull();

    rerender(
      <NodeSettingsPopover nodeId="a" isOpen title="Text Settings">
        <span>settings for a</span>
      </NodeSettingsPopover>
    );
    act(() => useInspectorStore.setState({ nodeId: null, slot: null }));
    expect(screen.queryByText('settings for a')).toBeNull();
  });
});
