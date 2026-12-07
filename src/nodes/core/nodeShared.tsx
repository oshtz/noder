/**
 * Pieces shared by the generation nodes (text, image, video, audio, upscaler).
 */

import React, { useEffect, MouseEvent } from 'react';
import {
  ReplicateModelPicker,
  type PickedModelSource,
  type PickerModelType,
} from '../../components/ReplicateModelPicker';
import { modelBadge, updateNodeData } from '../../utils/nodeData';
import { resolveProvider } from '../../engine/providers/resolve';
import type { GenerationKind } from '../../engine/types';
import type { SchemaStatus } from '../../types/imageNode';

// =============================================================================
// Model selection
// =============================================================================

/** Store a newly picked model, with the provider it was picked from. */
export function selectNodeModel(nodeId: string, model: string, source?: PickedModelSource): void {
  updateNodeData(
    nodeId,
    { model, metadata: modelBadge(model), provider: source ?? null },
    { history: true }
  );
}

interface ModelPickerOverlayProps {
  nodeId: string;
  isOpen: boolean;
  onClose: () => void;
  value: string;
  modelType: PickerModelType;
  placeholder: string;
}

/** The model search box that opens from a node's model badge. */
export const ModelPickerOverlay: React.FC<ModelPickerOverlayProps> = ({
  nodeId,
  isOpen,
  onClose,
  value,
  modelType,
  placeholder,
}) => {
  useEffect(() => {
    if (!isOpen) return undefined;

    const handleClickOutside = (event: globalThis.MouseEvent): void => {
      const target = event.target as Element;
      if (!target.closest('.replicate-model-picker') && !target.closest('.node-metadata-badge')) {
        onClose();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      style={{
        position: 'absolute',
        top: '40px',
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 10000,
        minWidth: '300px',
      }}
      className="nodrag"
      onClick={(e: MouseEvent<HTMLDivElement>) => e.stopPropagation()}
    >
      <ReplicateModelPicker
        value={value}
        onChange={(model, source) => {
          selectNodeModel(nodeId, model, source);
          if (source) onClose();
        }}
        placeholder={placeholder}
        collectionSlug={null}
        modelType={modelType}
      />
    </div>
  );
};

// =============================================================================
// Small UI pieces
// =============================================================================

export const ChipPreviewToggle: React.FC<{ show: boolean; onToggle: () => void }> = ({
  show,
  onToggle,
}) => (
  <div
    className="chip-preview-toggle"
    style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      padding: '8px 0',
      borderBottom: '1px solid var(--border-color, #333)',
      marginBottom: '8px',
    }}
  >
    <span style={{ fontSize: '12px', color: 'var(--text-color)' }}>Show chip preview</span>
    <button
      onClick={onToggle}
      style={{
        background: show ? 'var(--primary-color, #6366f1)' : 'transparent',
        border: '1px solid var(--primary-color, #6366f1)',
        borderRadius: '4px',
        padding: '4px 8px',
        fontSize: '10px',
        fontWeight: '600',
        color: show ? 'white' : 'var(--primary-color, #6366f1)',
        cursor: 'pointer',
      }}
    >
      {show ? 'ON' : 'OFF'}
    </button>
  </div>
);

export const NodeErrorBanner: React.FC<{ error: string | null }> = ({ error }) =>
  error ? (
    // Laid over the top of the node and scrolled when long, so it never runs
    // into the prompt pinned to the bottom of a fixed-size node.
    <div
      role="alert"
      className="nodrag nowheel"
      style={{
        position: 'absolute',
        top: '8px',
        left: '8px',
        right: '8px',
        maxHeight: '45%',
        overflowY: 'auto',
        zIndex: 5,
        color: '#fca5a5',
        fontSize: '12px',
        lineHeight: 1.4,
        padding: '8px 10px',
        background: '#2a1215',
        border: '1px solid rgba(239, 68, 68, 0.45)',
        borderRadius: '6px',
        overflowWrap: 'anywhere',
        userSelect: 'text',
      }}
    >
      {error}
    </div>
  ) : null;

// =============================================================================
// Model parameters
// =============================================================================

/** The provider whose per-model input schema applies to a node, if any. */
export function getSchemaProvider(
  model: string | undefined,
  kind: GenerationKind,
  explicit: unknown
): 'replicate' | 'fal' | null {
  const provider = resolveProvider({ model: model || '', kind, explicit });
  return provider === 'replicate' || provider === 'fal' ? provider : null;
}

/** One line about the model's own parameters, with a way to load them again. */
export const ModelSchemaStatus: React.FC<{
  status: SchemaStatus;
  error: string | null;
  fieldCount: number;
  onRefresh: () => void;
}> = ({ status, error, fieldCount, onRefresh }) => (
  <div
    style={{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginBottom: 8,
      fontSize: '12px',
    }}
  >
    <span
      style={{
        opacity: status === 'error' ? 1 : 0.7,
        color: status === 'error' ? '#ef4444' : undefined,
      }}
    >
      {status === 'loading' && 'Loading model parameters...'}
      {status === 'loaded' && `Model parameters loaded (${fieldCount})`}
      {status === 'error' && (error || 'Unable to load model parameters.')}
      {status === 'idle' && 'Standard parameters'}
    </span>
    <button
      type="button"
      onClick={onRefresh}
      style={{
        fontSize: '11px',
        padding: '4px 8px',
        background: 'transparent',
        border: '1px solid var(--border-color, #444)',
        borderRadius: '4px',
        color: 'var(--text-color)',
        cursor: 'pointer',
        opacity: 0.7,
      }}
    >
      Refresh
    </button>
  </div>
);
