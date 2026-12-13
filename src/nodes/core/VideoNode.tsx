/**
 * VideoNode - Generates videos.
 * Supports text-to-video and image-to-video generation.
 */

import React, { useState, useCallback, MouseEvent } from 'react';
import BaseNode from '../../components/BaseNode';
import { SchemaForm } from '../../components/SchemaForm';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import VideoNodePreview from '../../components/VideoNodePreview';
import { OutputStrip } from '../../components/OutputStrip';
import { useOutputItems } from '../../hooks/useOutputItems';
import { useMediaSrc } from '../../hooks/useLocalMediaSrc';
import NodeSettingsClipboard from '../../components/NodeSettingsClipboard';
import { getNodeSchema, NodeSchemaDefinition } from '../nodeSchemas';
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
import type {
  VideoNodeProps,
  CreateVideoNodeParams,
  VideoNodeData,
  VideoFormState,
} from '../../types/videoNode';

// =============================================================================
// Constants
// =============================================================================

export const NODE_TYPE = 'video';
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
}: CreateVideoNodeParams): {
  id: string;
  type: string;
  position: { x: number; y: number };
  style: { width: number; height: number };
  data: VideoNodeData;
} => ({
  id,
  type: NODE_TYPE,
  position: position || { x: 0, y: 0 },
  style: { width: 320, height: 280 },
  data: {
    title: 'Video Generation',
    onRemove: handleRemoveNode,
    handles,
    ...definition.defaults,
    ...(defaultModel ? { model: defaultModel } : {}),
    ...(defaultModel && defaultProvider ? { provider: defaultProvider } : {}),
    output: null,
    status: 'idle',
  } as VideoNodeData,
});

// =============================================================================
// VideoNode Component
// =============================================================================

const VideoNode: React.FC<VideoNodeProps> = ({ id, data, selected = false }) => {
  const { formState, settings, setField, applyForm } = useNodeForm<VideoFormState>(
    id,
    definition,
    data
  );
  const { isProcessing, error, handleGenerate, regenerateItems } = useNodeRun(id, data);
  const { hasChipsConnected, promptWithChips } = useChipPreview(id, formState.prompt);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState(false);
  const [showChipPreview, setShowChipPreview] = useState(true);
  // An output that failed to load is hidden, not deleted: the file may be back later.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  // The model's own parameters (aspect ratio, resolution, durations it offers...).
  const schemaProvider = getSchemaProvider(formState.model, 'video', data.provider);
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
  const videoUrl = output && output !== failedUrl ? output : null;

  const handlePromptChange = useCallback((value: string) => setField('prompt', value), [setField]);
  const handleVideoError = useCallback(() => setFailedUrl(output), [output]);
  const closeModelPicker = useCallback(() => setIsModelPickerOpen(false), []);

  return (
    <>
      <BaseNode
        id={id}
        data={{
          ...data,
          title: 'Video Generation',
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
          modelType="video"
          placeholder="Search for video models..."
        />
        <OutputStrip results={results} onRegenerate={regenerateItems} kind="video" />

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
          <VideoNodePreview
            nodeId={id}
            videoUrl={videoUrl}
            prompt={formState.prompt || ''}
            previewPrompt={promptWithChips}
            showChipPreview={showChipPreview}
            hasChipsConnected={hasChipsConnected}
            isProcessing={isProcessing}
            onPromptChange={handlePromptChange}
            onSubmit={handleGenerate}
            onVideoError={handleVideoError}
          />
        </div>

        <NodeErrorBanner error={error} />
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected} title="Video Generation Settings">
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
          {isProcessing ? 'Generating...' : 'Generate Video'}
        </button>
      </NodeSettingsPopover>
    </>
  );
};

export default VideoNode;
