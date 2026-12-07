import React, { ReactNode } from 'react';
import ReactDOM from 'react-dom';
import { useInspectorStore } from '../stores/useInspectorStore';

interface NodeSettingsPopoverProps {
  /** The node these settings belong to. */
  nodeId: string;
  /** Whether the node is selected. */
  isOpen: boolean;
  /** Accessible name for the settings group. */
  title?: string;
  children: ReactNode;
}

/**
 * A node's settings form.
 *
 * Rendered by the node, shown inside the inspector panel while the inspector
 * is showing that node (the inspector owns a slot element, see
 * useInspectorStore). Keeping the form in the node's own tree means it reads
 * the same data and uses the same handlers as the node on the canvas.
 */
export const NodeSettingsPopover: React.FC<NodeSettingsPopoverProps> = ({
  nodeId,
  isOpen,
  title,
  children,
}) => {
  const inspectorSlot = useInspectorStore((state) => (state.nodeId === nodeId ? state.slot : null));

  if (!isOpen || !inspectorSlot) return null;

  return ReactDOM.createPortal(
    <div className="node-settings-inline nodrag" role="group" aria-label={title || 'Node settings'}>
      {children}
    </div>,
    inspectorSlot
  );
};
