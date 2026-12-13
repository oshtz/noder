/**
 * ImageNode - Generates images.
 * Supports text-to-image, image-to-image, and image editing models.
 */

import React, { useState, useCallback } from 'react';
import BaseNode from '../../components/BaseNode';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import ImageNodePreview from '../../components/ImageNodePreview';
import { OutputStrip } from '../../components/OutputStrip';
import { useOutputItems } from '../../hooks/useOutputItems';
import { useMediaSrc } from '../../hooks/useLocalMediaSrc';
import ImageNodeSettings from '../../components/ImageNodeSettings';
import { getNodeSchema, NodeSchemaDefinition } from '../nodeSchemas';
import { useImageNodeSchema } from '../../hooks/useImageNodeSchema';
import { useNodeForm } from '../../hooks/useNodeForm';
import { useNodeRun } from '../../hooks/useNodeRun';
import { useChipPreview, useConnectedImages } from '../../hooks/useConnectedChips';
import { modelBadge } from '../../utils/nodeData';
import { ModelPickerOverlay, NodeErrorBanner, getSchemaProvider } from './nodeShared';
import type {
  ImageNodeProps,
  CreateImageNodeParams,
  ImageNodeData,
  ImageFormState,
} from '../../types/imageNode';

// =============================================================================
// Constants
// =============================================================================

export const NODE_TYPE = 'image';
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
}: CreateImageNodeParams): {
  id: string;
  type: string;
  position: { x: number; y: number };
  style: { width: number; height: number };
  data: ImageNodeData;
} => ({
  id,
  type: NODE_TYPE,
  position: position || { x: 0, y: 0 },
  style: { width: 320, height: 280 },
  data: {
    title: 'Image Generation',
    onRemove: handleRemoveNode,
    handles,
    ...definition.defaults,
    ...(defaultModel ? { model: defaultModel } : {}),
    ...(defaultModel && defaultProvider ? { provider: defaultProvider } : {}),
    output: null,
    status: 'idle',
  } as ImageNodeData,
});

// =============================================================================
// ImageNode Component
// =============================================================================

const ImageNode: React.FC<ImageNodeProps> = ({ id, data, selected = false }) => {
  const { formState, settings, setField, applyForm } = useNodeForm<ImageFormState>(
    id,
    definition,
    data
  );
  const { isProcessing, error, handleGenerate, regenerateItems } = useNodeRun(id, data);
  const { hasChipsConnected, promptWithChips } = useChipPreview(id, formState.prompt);
  const connectedImagePreviews = useConnectedImages(id);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState(false);
  const [showChipPreview, setShowChipPreview] = useState(true);
  // An output that failed to load is hidden, not deleted: the file may be back later.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  // Replicate and fal.ai publish per-model parameters.
  const schemaProvider = getSchemaProvider(formState.model, 'image', data.provider);
  const hasModelSchema = schemaProvider !== null;

  const { dynamicFields, schemaStatus, schemaError, activeDefinition, refreshSchema } =
    useImageNodeSchema({
      nodeId: id,
      modelId: formState.model,
      definition,
      data: data as Record<string, unknown>,
      enabled: hasModelSchema,
      provider: schemaProvider || 'replicate',
    });

  const results = useOutputItems(id, data);
  // The saved copy outlives the provider's URL.
  const output = useMediaSrc(results.activeSource, results.activeValue).src;
  const imageUrl = output && output !== failedUrl ? output : null;

  const handlePromptChange = useCallback((value: string) => setField('prompt', value), [setField]);
  const handleImageError = useCallback(() => setFailedUrl(output), [output]);
  const closeModelPicker = useCallback(() => setIsModelPickerOpen(false), []);

  return (
    <>
      <BaseNode
        id={id}
        data={{
          ...data,
          title: 'Image Generation',
          metadata: data.metadata || modelBadge(formState.model),
          onMetadataClick: () => setIsModelPickerOpen(true),
        }}
        handles={handles}
        selected={selected}
        error={error}
        isLoading={isProcessing}
        contentStyle={{
          padding: 0,
          borderRadius: '16px',
          overflow: 'hidden',
        }}
        dragHandleStyle={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: '16px',
          minHeight: 0,
          padding: 0,
          zIndex: 2,
        }}
      >
        <ModelPickerOverlay
          nodeId={id}
          isOpen={isModelPickerOpen}
          onClose={closeModelPicker}
          value={formState.model}
          modelType="image"
          placeholder="Search for image models..."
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
          <ImageNodePreview
            nodeId={id}
            imageUrl={imageUrl}
            prompt={formState.prompt || ''}
            previewPrompt={promptWithChips}
            showChipPreview={showChipPreview}
            hasChipsConnected={hasChipsConnected}
            isProcessing={isProcessing}
            onPromptChange={handlePromptChange}
            onSubmit={handleGenerate}
            onImageError={handleImageError}
          />
        </div>

        <NodeErrorBanner error={error} />
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected} title="Image Generation Settings">
        <ImageNodeSettings
          nodeType={NODE_TYPE}
          formState={formState}
          settings={settings}
          hasModelSchema={hasModelSchema}
          activeDefinition={activeDefinition}
          schemaStatus={schemaStatus}
          schemaError={schemaError}
          dynamicFieldCount={dynamicFields.length}
          hasChipsConnected={hasChipsConnected}
          showChipPreview={showChipPreview}
          connectedImagePreviews={connectedImagePreviews}
          isProcessing={isProcessing}
          onFormChange={applyForm}
          onApplyClipboard={applyForm}
          onToggleChipPreview={() => setShowChipPreview(!showChipPreview)}
          onRefreshSchema={refreshSchema}
          onGenerate={handleGenerate}
        />
      </NodeSettingsPopover>
    </>
  );
};

export default ImageNode;
