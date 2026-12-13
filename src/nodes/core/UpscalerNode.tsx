/**
 * UpscalerNode - Upscales a connected image (or an image URL).
 */

import React, { useState, useCallback, MouseEvent } from 'react';
import { Position } from '@xyflow/react';
import BaseNode from '../../components/BaseNode';
import { OutputStrip } from '../../components/OutputStrip';
import { useOutputItems } from '../../hooks/useOutputItems';
import { useMediaSrc } from '../../hooks/useLocalMediaSrc';
import { SchemaForm } from '../../components/SchemaForm';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import NodeSettingsClipboard from '../../components/NodeSettingsClipboard';
import { HandleDataType } from '../../constants/handleTypes';
import { getNodeSchema, NodeSchemaDefinition } from '../nodeSchemas';
import { useNodeForm } from '../../hooks/useNodeForm';
import { useNodeRun } from '../../hooks/useNodeRun';
import { modelBadge } from '../../utils/nodeData';
import { ModelPickerOverlay, NodeErrorBanner } from './nodeShared';

// =============================================================================
// Types
// =============================================================================

interface HandleDefinition {
  id: string;
  type: 'source' | 'target';
  position: Position;
  dataType: HandleDataType;
}

interface UpscalerNodeData {
  [key: string]: unknown;
  title: string;
  onRemove: (id: string) => void;
  handles: HandleDefinition[];
  model: string;
  prompt?: string;
  scale?: number;
  imageUrl?: string;
  output: string | null;
  status: string;
  metadata?: string;
  isProcessing?: boolean;
}

interface UpscalerNodeProps {
  id: string;
  data: UpscalerNodeData;
  selected?: boolean;
}

interface CreateNodeParams {
  id: string;
  handleRemoveNode: (id: string) => void;
  position?: { x: number; y: number };
  defaultModel?: string;
  /** Provider the default model runs on (from Settings). */
  defaultProvider?: string;
}

interface FormState {
  model: string;
  prompt?: string;
  scale?: number;
  imageUrl?: string;
  [key: string]: unknown;
}

// =============================================================================
// Constants
// =============================================================================

export const NODE_TYPE = 'upscaler';
const definition = getNodeSchema(NODE_TYPE) as NodeSchemaDefinition;
const handles = definition?.handles || [];

// =============================================================================
// Node Factory
// =============================================================================

export const createNode = ({
  id,
  handleRemoveNode,
  position,
  defaultModel,
  defaultProvider,
}: CreateNodeParams): {
  id: string;
  type: string;
  position: { x: number; y: number };
  style: { width: number; height: number };
  data: UpscalerNodeData;
} => ({
  id,
  type: NODE_TYPE,
  position: position || { x: 0, y: 0 },
  style: { width: 320, height: 280 },
  data: {
    title: 'Upscaler',
    onRemove: handleRemoveNode,
    handles,
    ...definition.defaults,
    ...(defaultModel ? { model: defaultModel } : {}),
    ...(defaultModel && defaultProvider ? { provider: defaultProvider } : {}),
    output: null,
    status: 'idle',
  } as UpscalerNodeData,
});

// =============================================================================
// UpscalerNode Component
// =============================================================================

const UpscalerNode: React.FC<UpscalerNodeProps> = ({ id, data, selected = false }) => {
  const { formState, settings, applyForm } = useNodeForm<FormState>(id, definition, data);
  const { isProcessing, error, handleGenerate, regenerateItems } = useNodeRun(id, data);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState<boolean>(false);
  // An output that failed to load is hidden, not deleted: the file may be back later.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  const results = useOutputItems(id, data);
  // The saved copy outlives the provider's URL.
  const output = useMediaSrc(results.activeSource, results.activeValue).src;
  const previewUrl = output && output !== failedUrl ? output : null;
  const closeModelPicker = useCallback(() => setIsModelPickerOpen(false), []);

  return (
    <>
      <BaseNode
        id={id}
        data={{
          ...data,
          title: 'Upscaler',
          metadata: data.metadata || modelBadge(formState.model),
          onMetadataClick: () => setIsModelPickerOpen(true),
        }}
        handles={handles}
        selected={selected}
        error={error}
        isLoading={isProcessing}
      >
        <ModelPickerOverlay
          nodeId={id}
          isOpen={isModelPickerOpen}
          onClose={closeModelPicker}
          value={formState.model}
          modelType="upscaler"
          placeholder="Search for upscaler models..."
        />
        <OutputStrip results={results} onRegenerate={regenerateItems} kind="image" />
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
          }}
        >
          {previewUrl ? (
            <img
              src={previewUrl}
              alt="Upscaled preview"
              className="node-preview-image nodrag"
              onError={() => setFailedUrl(output)}
            />
          ) : (
            <div
              style={{
                color: '#888',
                fontSize: '13px',
                textAlign: 'center',
                padding: '0 16px',
              }}
            >
              {isProcessing ? 'Upscaling...' : 'Connect an image to upscale'}
            </div>
          )}
        </div>
        <NodeErrorBanner error={error} />
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected} title="Upscaler Settings">
        <NodeSettingsClipboard nodeType={NODE_TYPE} values={settings} onApply={applyForm} />
        <SchemaForm definition={definition} values={formState} onChange={applyForm} />
        <button
          className="primary-button"
          onClick={(e: MouseEvent<HTMLButtonElement>) => {
            e.preventDefault();
            handleGenerate();
          }}
          disabled={isProcessing}
          style={{ marginTop: 12, width: '100%' }}
        >
          {isProcessing ? 'Upscaling...' : 'Run Upscaler'}
        </button>
      </NodeSettingsPopover>
    </>
  );
};

export default UpscalerNode;
