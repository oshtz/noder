import React, {
  useRef,
  useEffect,
  useState,
  useCallback,
  ReactNode,
  CSSProperties,
  KeyboardEvent,
  ChangeEvent,
  MouseEvent,
} from 'react';
import { Handle, Position } from '@xyflow/react';
import { NodeResizer } from '@xyflow/react';
import { getHandleColor, HandleDataType } from '../constants/handleTypes';
import { updateNodeData } from '../utils/nodeData';

// =============================================================================
// Types
// =============================================================================

interface HandleDefinition {
  id: string;
  type: 'input' | 'output' | 'target' | 'source';
  position: Position;
  dataType?: HandleDataType;
  style?: CSSProperties;
  /** Shown next to the port; used when a node has several inputs. */
  label?: string;
}

interface NodeData {
  title?: string;
  customTitle?: string | null;
  metadata?: string;
  output?: unknown;
  error?: string | null;
  isProcessing?: boolean;
  /** Items finished so far, while the node runs once per list item. */
  runProgress?: { completed: number; total: number };
  lastRunDurationMs?: number;
  executionOrder?: number;
  onRemove?: (id: string) => void;
  onMetadataClick?: () => void;
}

interface BaseNodeProps {
  [key: string]: unknown;
  id: string;
  data: NodeData;
  selected?: boolean;
  children?: ReactNode;
  handles?: HandleDefinition[];
  className?: string;
  error?: string | null;
  contentStyle?: CSSProperties;
  dragHandleStyle?: CSSProperties;
  /** The node is generating: drawn the same way on every node type. */
  isLoading?: boolean;
}

// =============================================================================
// Helper Functions
// =============================================================================

const formatDuration = (ms: number): string => {
  if (!ms || Number.isNaN(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round(seconds % 60);
  return `${minutes}m ${remainder}s`;
};

// =============================================================================
// BaseNode Component
// =============================================================================

const BaseNode: React.FC<BaseNodeProps> = ({
  id,
  data,
  selected = false,
  children,
  handles = [],
  className = '',
  contentStyle = {},
  dragHandleStyle = {},
  isLoading = false,
}) => {
  const [isHovered, setIsHovered] = useState(false);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [editedTitle, setEditedTitle] = useState('');
  const titleInputRef = useRef<HTMLInputElement>(null);
  const nodeRef = useRef<HTMLDivElement>(null);

  // Focus input when editing starts
  useEffect(() => {
    if (isEditingTitle && titleInputRef.current) {
      titleInputRef.current.focus();
      titleInputRef.current.select();
    }
  }, [isEditingTitle]);

  const handleTitleDoubleClick = useCallback(
    (e: MouseEvent<HTMLSpanElement>): void => {
      e.stopPropagation();
      setEditedTitle(data.customTitle || data.title || '');
      setIsEditingTitle(true);
    },
    [data.customTitle, data.title]
  );

  const handleTitleChange = useCallback((e: ChangeEvent<HTMLInputElement>): void => {
    setEditedTitle(e.target.value);
  }, []);

  const handleTitleBlur = useCallback((): void => {
    const trimmedTitle = editedTitle.trim();
    if (trimmedTitle && trimmedTitle !== data.title) {
      updateNodeData(id, { customTitle: trimmedTitle }, { history: true });
    } else if (!trimmedTitle || trimmedTitle === data.title) {
      // Clear custom title if empty or same as default
      updateNodeData(id, { customTitle: null }, { history: true });
    }
    setIsEditingTitle(false);
  }, [editedTitle, data.title, id]);

  const handleTitleKeyDown = useCallback((e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault();
      titleInputRef.current?.blur();
    } else if (e.key === 'Escape') {
      setIsEditingTitle(false);
    }
  }, []);

  const statusBadges = [
    data.isProcessing
      ? {
          label: data.runProgress
            ? `Running ${data.runProgress.completed}/${data.runProgress.total}`
            : 'Running',
          className: 'running',
          title: data.runProgress ? 'Running once per list item' : 'Node is currently running',
        }
      : null,
    data.error
      ? {
          label: 'Failed',
          className: 'failed',
          title: data.error,
        }
      : null,
    !data.error && data.output
      ? {
          label: 'Output ready',
          className: 'output',
          title: 'This node has a recent output',
        }
      : null,
  ].filter(Boolean) as Array<{ label: string; className: string; title: string }>;

  return (
    <div
      className="base-node-container"
      style={{ position: 'relative', width: '100%', height: '100%' }}
    >
      {/* Extended Hover Area - invisible padding around node to detect hover near handles */}
      <div
        style={{
          position: 'absolute',
          top: '-24px',
          left: '-24px',
          right: '-24px',
          bottom: '-24px',
          pointerEvents: 'auto',
          zIndex: -1,
        }}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
      />

      {/* Floating Header Above Node */}
      <div
        className="node-floating-header"
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
      >
        {isEditingTitle ? (
          <input
            ref={titleInputRef}
            type="text"
            className="node-floating-title-input nodrag"
            value={editedTitle}
            onChange={handleTitleChange}
            onBlur={handleTitleBlur}
            onKeyDown={handleTitleKeyDown}
          />
        ) : (
          <span
            className="node-floating-title"
            onDoubleClick={handleTitleDoubleClick}
            title="Double-click to rename"
          >
            {data.customTitle || data.title}
          </span>
        )}
        <div className="node-floating-meta">
          {data.metadata && (
            <span
              className="node-floating-metadata nodrag"
              onClick={(e: MouseEvent<HTMLSpanElement>) => {
                e.preventDefault();
                e.stopPropagation();
                if (data.onMetadataClick) {
                  data.onMetadataClick();
                }
              }}
              style={{ cursor: data.onMetadataClick ? 'pointer' : 'default' }}
              title={data.onMetadataClick ? 'Click to change model' : ''}
            >
              {data.metadata}
            </span>
          )}
          {data.lastRunDurationMs && (
            <span className="node-floating-timer nodrag" title="Last execution time">
              {formatDuration(data.lastRunDurationMs)}
            </span>
          )}
          {statusBadges.length > 0 && (
            <span className="node-status-row" aria-label="Node status">
              {statusBadges.map((badge) => (
                <span
                  key={badge.label}
                  className={`node-status-badge ${badge.className}`}
                  title={badge.title}
                >
                  {badge.label}
                </span>
              ))}
            </span>
          )}
        </div>
      </div>

      <div
        ref={nodeRef}
        className={`resizable-node${className ? ' ' + className : ''}`}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
      >
        <NodeResizer
          minWidth={150}
          minHeight={60}
          isVisible={selected}
          lineStyle={{ borderWidth: 1 }}
          handleStyle={{ width: 8, height: 8 }}
          keepAspectRatio={false}
        />

        {/* Working state: grain over the whole card, clipped to its corners. */}
        {(isLoading || data.isProcessing) && (
          <div className="node-noise-overlay" aria-hidden="true" />
        )}

        {/* Drag Handle Bar */}
        <div
          className="custom-drag-handle"
          style={{ minHeight: '8px', padding: '4px', ...dragHandleStyle }}
        ></div>

        {/* Node Content */}
        <div
          className="node-content nodrag"
          style={{
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            padding: '12px',
            ...contentStyle,
          }}
        >
          {children}
        </div>

        {/* Render Handles - Positioned outside node */}
        {handles.map((handle) => {
          // Calculate offset to position handles outside the node
          const isInput = handle.type === 'input' || handle.type === 'target';
          const isOutput = handle.type === 'output' || handle.type === 'source';

          // Position handles outside the node boundary. React Flow centres a
          // handle on the edge it sits on, so this is where its middle goes.
          let offsetStyle: CSSProperties = {};
          if (handle.position === Position.Left) {
            offsetStyle = { left: '-12px' };
          } else if (handle.position === Position.Right) {
            offsetStyle = { right: '-12px' };
          } else if (handle.position === Position.Top) {
            offsetStyle = { top: '-12px' };
          } else if (handle.position === Position.Bottom) {
            offsetStyle = { bottom: '-12px' };
          }

          return (
            <Handle
              key={handle.id}
              className="node-port-handle"
              type={isInput ? 'target' : isOutput ? 'source' : (handle.type as 'target' | 'source')}
              position={handle.position}
              id={handle.id}
              style={{
                color: getHandleColor(handle.dataType || 'text'),
                width: 32,
                height: 32,
                border: 'none',
                background: 'transparent',
                transition: 'opacity 0.2s ease-in-out',
                opacity: isHovered || selected ? 1 : 0,
                ...offsetStyle,
                ...handle.style, // Apply custom positioning
              }}
            >
              <span className="node-port-handle-dot" aria-hidden="true" />
              {handle.label && (
                <span
                  className={`node-port-label ${handle.position === Position.Right ? 'right' : 'left'}`}
                >
                  {handle.label}
                </span>
              )}
            </Handle>
          );
        })}
      </div>
    </div>
  );
};

export default BaseNode;
