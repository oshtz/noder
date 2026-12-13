/**
 * AudioNode - Generates audio (music, speech, sound effects) from a prompt.
 */

import React, { useState, useCallback, MouseEvent } from 'react';
import { Position } from '@xyflow/react';
import BaseNode from '../../components/BaseNode';
import { OutputStrip } from '../../components/OutputStrip';
import { useOutputItems } from '../../hooks/useOutputItems';
import { useMediaSrc } from '../../hooks/useLocalMediaSrc';
import { SchemaForm } from '../../components/SchemaForm';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import { MinimalPromptInput } from '../../components/MinimalPromptInput';
import { HandleDataType } from '../../constants/handleTypes';
import { getNodeSchema, NodeSchemaDefinition } from '../nodeSchemas';
import NodeSettingsClipboard from '../../components/NodeSettingsClipboard';
import { useNodeForm } from '../../hooks/useNodeForm';
import { useNodeRun } from '../../hooks/useNodeRun';
import { useChipPreview } from '../../hooks/useConnectedChips';
import { modelBadge } from '../../utils/nodeData';
import { useImageNodeSchema } from '../../hooks/useImageNodeSchema';
import {
  ChipPreviewToggle,
  ModelPickerOverlay,
  ModelSchemaStatus,
  NodeErrorBanner,
  getSchemaProvider,
} from './nodeShared';

// =============================================================================
// Types
// =============================================================================

interface HandleDefinition {
  id: string;
  type: 'source' | 'target';
  position: Position;
  dataType: HandleDataType;
}

interface AudioNodeData {
  [key: string]: unknown;
  title: string;
  onRemove: (id: string) => void;
  handles: HandleDefinition[];
  model: string;
  prompt?: string;
  content?: string;
  duration?: number;
  temperature?: number;
  output: string | null;
  status: string;
  metadata?: string;
  isProcessing?: boolean;
}

interface AudioNodeProps {
  id: string;
  data: AudioNodeData;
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
  duration?: number;
  temperature?: number;
  [key: string]: unknown;
}

// =============================================================================
// Constants
// =============================================================================

export const NODE_TYPE = 'audio';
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
  data: AudioNodeData;
} => ({
  id,
  type: NODE_TYPE,
  position: position || { x: 0, y: 0 },
  style: { width: 320, height: 220 },
  data: {
    title: 'Audio Generation',
    onRemove: handleRemoveNode,
    handles,
    ...definition.defaults,
    ...(defaultModel ? { model: defaultModel } : {}),
    ...(defaultModel && defaultProvider ? { provider: defaultProvider } : {}),
    output: null,
    status: 'idle',
  } as AudioNodeData,
});

// =============================================================================
// AudioNode Component
// =============================================================================

const AudioNode: React.FC<AudioNodeProps> = ({ id, data, selected = false }) => {
  const { formState, settings, setField, applyForm } = useNodeForm<FormState>(id, definition, data);
  const { isProcessing, error, handleGenerate, regenerateItems } = useNodeRun(id, data);
  const { hasChipsConnected, promptWithChips } = useChipPreview(id, formState.prompt);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState<boolean>(false);
  const [showChipPreview, setShowChipPreview] = useState<boolean>(true);
  // An output that failed to load is hidden, not deleted: the file may be back later.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  // The model's own parameters (voice, speed, format...).
  const schemaProvider = getSchemaProvider(formState.model, 'audio', data.provider);
  const { dynamicFields, schemaStatus, schemaError, activeDefinition, refreshSchema } =
    useImageNodeSchema({
      nodeId: id,
      modelId: formState.model,
      definition,
      data: data as Record<string, unknown>,
      enabled: schemaProvider !== null,
      provider: schemaProvider || 'replicate',
    });

  const results = useOutputItems(id, data);
  // The saved copy outlives the provider's URL.
  const output = useMediaSrc(results.activeSource, results.activeValue).src;
  const audioUrl = output && output !== failedUrl ? output : null;

  const handlePromptChange = useCallback((value: string) => setField('prompt', value), [setField]);
  const closeModelPicker = useCallback(() => setIsModelPickerOpen(false), []);

  return (
    <>
      <BaseNode
        id={id}
        data={{
          ...data,
          title: 'Audio Generation',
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
          modelType="audio"
          placeholder="Search for audio models..."
        />
        <OutputStrip results={results} onRegenerate={regenerateItems} kind="audio" />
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
          {audioUrl ? (
            <>
              <audio
                src={audioUrl}
                controls
                className="node-preview-audio nodrag"
                style={{
                  width: '100%',
                  maxWidth: '100%',
                }}
                onError={() => setFailedUrl(output)}
              />
              <div
                className="prompt-overlay-container"
                style={{
                  position: 'absolute',
                  bottom: 0,
                  left: 0,
                  right: 0,
                  minHeight: '60px',
                  opacity: 0,
                  transition: 'opacity 0.2s ease',
                  pointerEvents: 'none',
                }}
                onMouseEnter={(e: MouseEvent<HTMLDivElement>) =>
                  (e.currentTarget.style.opacity = '1')
                }
                onMouseLeave={(e: MouseEvent<HTMLDivElement>) =>
                  (e.currentTarget.style.opacity = '0')
                }
              >
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background:
                      'linear-gradient(to top, rgba(0,0,0,0.8) 0%, rgba(0,0,0,0.4) 50%, transparent 100%)',
                    pointerEvents: 'none',
                  }}
                />
                <div
                  style={{
                    position: 'relative',
                    minHeight: '50px',
                    pointerEvents: 'auto',
                    paddingTop: '10px',
                  }}
                >
                  <MinimalPromptInput
                    value={formState.prompt || ''}
                    previewValue={promptWithChips}
                    showPreview={showChipPreview && hasChipsConnected}
                    onChange={handlePromptChange}
                    onSubmit={handleGenerate}
                    placeholder="Describe the audio to generate"
                    isProcessing={isProcessing}
                  />
                </div>
              </div>
            </>
          ) : isProcessing ? (
            <div
              style={{
                color: 'var(--text-color)',
                opacity: 0.5,
                fontSize: '13px',
              }}
            >
              Generating...
            </div>
          ) : (
            <div
              style={{
                position: 'absolute',
                bottom: 0,
                left: 0,
                right: 0,
                minHeight: '50px',
              }}
            >
              <MinimalPromptInput
                value={formState.prompt || ''}
                onChange={handlePromptChange}
                onSubmit={handleGenerate}
                placeholder="Describe the audio to generate"
                isProcessing={isProcessing}
              />
            </div>
          )}
        </div>
        <NodeErrorBanner error={error} />
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected} title="Audio Generation Settings">
        <NodeSettingsClipboard nodeType={NODE_TYPE} values={settings} onApply={applyForm} />
        {hasChipsConnected && (
          <ChipPreviewToggle
            show={showChipPreview}
            onToggle={() => setShowChipPreview(!showChipPreview)}
          />
        )}
        {schemaProvider && (
          <ModelSchemaStatus
            status={schemaStatus}
            error={schemaError}
            fieldCount={dynamicFields.length}
            onRefresh={refreshSchema}
          />
        )}
        <SchemaForm definition={activeDefinition} values={formState} onChange={applyForm} />
        <button
          className="primary-button"
          onClick={(e: MouseEvent<HTMLButtonElement>) => {
            e.preventDefault();
            handleGenerate();
          }}
          disabled={isProcessing}
          style={{ marginTop: 12, width: '100%' }}
        >
          {isProcessing ? 'Generating...' : 'Generate Audio'}
        </button>
      </NodeSettingsPopover>
    </>
  );
};

export default AudioNode;
