import React, { useEffect } from 'react';
import type { Edge, Node } from '@xyflow/react';
import { FaPlay, FaRedo, FaTimes } from 'react-icons/fa';
import type { FailedNode } from '../hooks/useWorkflowExecution';
import type { Output } from './gallery';
import { useInspectorStore } from '../stores/useInspectorStore';
import './WorkflowUX.css';

interface NodeInspectorPanelProps {
  selectedNode: Node | null;
  incomingEdges: Edge[];
  outgoingEdges: Edge[];
  outputs: Output[];
  failedNode: FailedNode | null;
  onRunNode: (nodeId: string) => void | Promise<void>;
  onRetryNode: (nodeId: string) => void | Promise<void>;
  onDeleteNode?: (nodeId: string) => void | Promise<void>;
  onMoveNodeOrder?: (nodeId: string, direction: 'up' | 'down') => void;
  onClose: () => void;
}

const pluralize = (count: number, singular: string): string =>
  `${count} ${count === 1 ? singular : `${singular}s`}`;

const formatDuration = (ms: unknown): string | null => {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
};

/** Names for node types whose nodes can lack a title (nodes placed by a template). */
const TYPE_TITLES: Record<string, string> = {
  list: 'List',
  element: 'Element',
  'extract-frame': 'Extract Frame',
  'join-clips': 'Join Clips',
  'add-audio': 'Add Audio',
  'trim-clip': 'Trim Clip',
};

/** Node types that run a model. The others have no model to show. */
const MODEL_NODE_TYPES = new Set(['text', 'image', 'upscaler', 'video', 'audio']);

const getNodeTitle = (node: Node): string => {
  const data = node.data || {};
  return String(
    data.customTitle ||
      data.title ||
      data.label ||
      TYPE_TITLES[node.type || ''] ||
      node.type ||
      node.id
  );
};

const NodeInspectorPanel: React.FC<NodeInspectorPanelProps> = ({
  selectedNode,
  incomingEdges,
  outgoingEdges,
  outputs,
  failedNode,
  onRunNode,
  onRetryNode,
  onDeleteNode,
  onMoveNodeOrder,
  onClose,
}) => {
  const setInspectorNodeId = useInspectorStore((state) => state.setNodeId);
  const setInspectorSlot = useInspectorStore((state) => state.setSlot);
  const selectedId = selectedNode?.id ?? null;

  // Tell the selected node that the inspector is showing it, so it can render
  // its settings form into the slot below.
  useEffect(() => {
    setInspectorNodeId(selectedId);
    return () => setInspectorNodeId(null);
  }, [selectedId, setInspectorNodeId]);

  if (!selectedNode) {
    return null;
  }

  const nodeTitle = getNodeTitle(selectedNode);
  const model = selectedNode.data?.model || selectedNode.data?.metadata || 'No model selected';
  const nodeOutputs = outputs.filter((output) => output.nodeId === selectedNode.id);
  const duration = formatDuration(selectedNode.data?.lastRunDurationMs);
  const error = failedNode?.error || selectedNode.data?.error;

  return (
    <aside className="node-inspector-panel" aria-label={`Node inspector for ${nodeTitle}`}>
      <div className="inspector-header">
        <div>
          <p className="inspector-eyebrow">{selectedNode.type || 'Node'}</p>
          <h2 className="inspector-title">{nodeTitle}</h2>
        </div>
        <button
          type="button"
          className="inspector-close"
          onClick={onClose}
          aria-label="Close inspector"
        >
          <FaTimes aria-hidden="true" />
        </button>
      </div>

      <div className="inspector-body">
        {selectedNode.type !== 'comfyui' &&
          (MODEL_NODE_TYPES.has(selectedNode.type || '') || !!selectedNode.data?.model) && (
            <section className="inspector-section">
              <p className="inspector-section-title">Model</p>
              <div className="inspector-model">{String(model)}</div>
            </section>
          )}

        <section className="inspector-section inspector-settings-section">
          <p className="inspector-section-title">Settings</p>
          <div ref={setInspectorSlot} className="inspector-settings-slot" />
        </section>

        <section className="inspector-section">
          <p className="inspector-section-title">Connections</p>
          <div className="inspector-chip-row">
            <span className="inspector-chip">{pluralize(incomingEdges.length, 'input')}</span>
            <span className="inspector-chip">{pluralize(outgoingEdges.length, 'output')}</span>
            <span className="inspector-chip">
              Order {String(selectedNode.data?.executionOrder || '?')}
            </span>
          </div>
        </section>

        <section className="inspector-section">
          <p className="inspector-section-title">Last Run</p>
          <div className="inspector-chip-row">
            <span className="inspector-chip">{pluralize(nodeOutputs.length, 'saved output')}</span>
            {duration && <span className="inspector-chip">{duration}</span>}
            {selectedNode.data?.output && <span className="inspector-chip">Node output ready</span>}
          </div>
        </section>

        {error && (
          <section className="inspector-section">
            <p className="inspector-section-title">Failure</p>
            <div className="inspector-error">{String(error)}</div>
          </section>
        )}

        <section className="inspector-section">
          <p className="inspector-section-title">Actions</p>
          <div className="inspector-actions">
            <button
              type="button"
              className="execution-action primary"
              onClick={() => void onRunNode(selectedNode.id)}
              aria-label="Run node"
            >
              <FaPlay aria-hidden="true" />
              Run node
            </button>
            <button
              type="button"
              className="execution-action"
              onClick={() => void onRetryNode(selectedNode.id)}
              aria-label="Retry node"
            >
              <FaRedo aria-hidden="true" />
              Retry node
            </button>
            {onMoveNodeOrder && (
              <>
                <button
                  type="button"
                  className="execution-action"
                  onClick={() => onMoveNodeOrder(selectedNode.id, 'up')}
                  aria-label="Move node earlier"
                >
                  Move up
                </button>
                <button
                  type="button"
                  className="execution-action"
                  onClick={() => onMoveNodeOrder(selectedNode.id, 'down')}
                  aria-label="Move node later"
                >
                  Move down
                </button>
              </>
            )}
            {onDeleteNode && (
              <button
                type="button"
                className="execution-action danger"
                onClick={() => void onDeleteNode(selectedNode.id)}
                aria-label="Delete node"
              >
                Delete
              </button>
            )}
          </div>
        </section>
      </div>
    </aside>
  );
};

export default NodeInspectorPanel;
