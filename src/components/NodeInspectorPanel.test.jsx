import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import NodeInspectorPanel from './NodeInspectorPanel';

const selectedNode = {
  id: 'image-1',
  type: 'image',
  position: { x: 0, y: 0 },
  data: {
    title: 'Image',
    customTitle: 'Hero render',
    model: 'black-forest-labs/flux',
    metadata: 'flux',
    executionOrder: 2,
    lastRunDurationMs: 1234,
    output: 'https://example.com/image.png',
  },
};

describe('NodeInspectorPanel', () => {
  it('summarizes the selected node and its workflow relationships', () => {
    render(
      <NodeInspectorPanel
        selectedNode={selectedNode}
        incomingEdges={[{ id: 'e1', source: 'text-1', target: 'image-1' }]}
        outgoingEdges={[{ id: 'e2', source: 'image-1', target: 'upscaler-1' }]}
        outputs={[{ id: 'out-1', nodeId: 'image-1', type: 'image', value: 'url' }]}
        failedNode={null}
        onRunNode={vi.fn()}
        onRetryNode={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText('Hero render')).toBeInTheDocument();
    expect(screen.getByText('black-forest-labs/flux')).toBeInTheDocument();
    expect(screen.getByText('1 input')).toBeInTheDocument();
    expect(screen.getByText('1 output')).toBeInTheDocument();
    expect(screen.getByText('1 saved output')).toBeInTheDocument();
    expect(screen.getByText('1.23s')).toBeInTheDocument();
  });

  it('shows node failure details and retries the selected node', async () => {
    const user = userEvent.setup();
    const onRetryNode = vi.fn();

    render(
      <NodeInspectorPanel
        selectedNode={{ ...selectedNode, data: { ...selectedNode.data, error: 'Missing API key' } }}
        incomingEdges={[]}
        outgoingEdges={[]}
        outputs={[]}
        failedNode={{ id: 'image-1', error: 'Missing API key', node: selectedNode }}
        onRunNode={vi.fn()}
        onRetryNode={onRetryNode}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByText('Missing API key')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /retry node/i }));
    expect(onRetryNode).toHaveBeenCalledWith('image-1');
  });

  it('renders nothing when no node is selected', () => {
    const { container } = render(
      <NodeInspectorPanel
        selectedNode={null}
        incomingEdges={[]}
        outgoingEdges={[]}
        outputs={[]}
        failedNode={null}
        onRunNode={vi.fn()}
        onRetryNode={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(container.firstChild).toBeNull();
    expect(screen.queryByText('Select a node')).not.toBeInTheDocument();
  });
});

describe('NodeInspectorPanel: title and Model section by node type', () => {
  const renderPanel = (node) =>
    render(
      <NodeInspectorPanel
        selectedNode={{ position: { x: 0, y: 0 }, ...node }}
        incomingEdges={[]}
        outgoingEdges={[]}
        outputs={[]}
        failedNode={null}
        onRunNode={vi.fn()}
        onRetryNode={vi.fn()}
        onClose={vi.fn()}
      />
    );

  it.each([
    ['list', 'List'],
    ['element', 'Element'],
    ['extract-frame', 'Extract Frame'],
    ['join-clips', 'Join Clips'],
    ['add-audio', 'Add Audio'],
    ['trim-clip', 'Trim Clip'],
  ])('titles an untitled %s node "%s"', (type, title) => {
    renderPanel({ id: `${type}-1`, type, data: {} });

    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(title);
    expect(screen.getByLabelText(`Node inspector for ${title}`)).toBeInTheDocument();
  });

  it('prefers the custom title, then the node’s own title, over the type name', () => {
    const { unmount } = renderPanel({
      id: 'join-1',
      type: 'join-clips',
      data: { title: 'Join Clips', customTitle: 'Final cut' },
    });
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Final cut');
    unmount();

    renderPanel({ id: 'list-1', type: 'list', data: { title: 'Shot list' } });
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Shot list');
  });

  it('falls back to the type, then the id, for other untitled nodes', () => {
    const { unmount } = renderPanel({ id: 'chip-1', type: 'chip', data: {} });
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('chip');
    unmount();

    renderPanel({ id: 'mystery-1', data: {} });
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('mystery-1');
  });

  it.each(['list', 'element', 'extract-frame', 'join-clips', 'add-audio', 'trim-clip', 'chip'])(
    'hides the Model section for a %s node, which runs no model',
    (type) => {
      renderPanel({ id: `${type}-1`, type, data: { metadata: 'leftover' } });

      expect(screen.queryByText('Model')).not.toBeInTheDocument();
      expect(screen.queryByText('No model selected')).not.toBeInTheDocument();
      expect(screen.queryByText('leftover')).not.toBeInTheDocument();
      expect(screen.getByText('Settings')).toBeInTheDocument();
    }
  );

  it.each(['text', 'image', 'upscaler', 'video', 'audio'])(
    'shows the Model section for a %s node even before a model is picked',
    (type) => {
      renderPanel({ id: `${type}-1`, type, data: {} });

      expect(screen.getByText('Model')).toBeInTheDocument();
      expect(screen.getByText('No model selected')).toBeInTheDocument();
    }
  );

  it('shows the model of any node that carries one', () => {
    renderPanel({ id: 'custom-1', type: 'custom', data: { model: 'owner/custom-model' } });

    expect(screen.getByText('Model')).toBeInTheDocument();
    expect(screen.getByText('owner/custom-model')).toBeInTheDocument();
  });
});
