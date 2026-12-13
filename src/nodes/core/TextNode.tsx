/**
 * TextNode - Generates text with a chat model.
 * Accepts a prompt (typed or connected), optional images, and chips.
 */

import React, { useState, useMemo, useCallback, MouseEvent } from 'react';
import BaseNode from '../../components/BaseNode';
import { OutputStrip } from '../../components/OutputStrip';
import { useOutputItems } from '../../hooks/useOutputItems';
import { SchemaForm } from '../../components/SchemaForm';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import TextNodePreview from '../../components/TextNodePreview';
import NodeSettingsClipboard from '../../components/NodeSettingsClipboard';
import { getNodeSchema, NodeSchemaDefinition } from '../nodeSchemas';
import { useNodeForm } from '../../hooks/useNodeForm';
import { useNodeRun } from '../../hooks/useNodeRun';
import { useChipPreview } from '../../hooks/useConnectedChips';
import { modelBadge } from '../../utils/nodeData';
import { ChipPreviewToggle, ModelPickerOverlay, NodeErrorBanner } from './nodeShared';
import type {
  TextNodeProps,
  CreateTextNodeParams,
  TextNodeData,
  TextFormState,
} from '../../types/textNode';

// =============================================================================
// Constants
// =============================================================================

export const NODE_TYPE = 'text';
const definition = getNodeSchema(NODE_TYPE) as NodeSchemaDefinition;
const handles = definition?.handles || [];

const normalizeTextOutput = (output: unknown): string | null => {
  if (output == null || output === '') return null;
  if (typeof output === 'string') return output;
  if (typeof output === 'number' || typeof output === 'boolean') return String(output);
  if (Array.isArray(output)) {
    return output
      .map((item) =>
        typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
          ? String(item)
          : JSON.stringify(item)
      )
      .join('');
  }
  if (typeof output === 'object') {
    const record = output as Record<string, unknown>;
    const value = [record.value, record.text, record.output].find(
      (item): item is string => typeof item === 'string'
    );
    return value || JSON.stringify(output, null, 2);
  }
  return null;
};

// =============================================================================
// Node Factory
// =============================================================================

export const createNode = ({
  id,
  handleRemoveNode,
  position,
  defaultModel,
  defaultProvider,
}: CreateTextNodeParams): {
  id: string;
  type: string;
  position: { x: number; y: number };
  style: { width: number; height: number };
  data: TextNodeData;
} => ({
  id,
  type: NODE_TYPE,
  position: position || { x: 0, y: 0 },
  style: { width: 320, height: 280 },
  data: {
    title: 'Text',
    onRemove: handleRemoveNode,
    handles,
    ...definition.defaults,
    ...(defaultModel ? { model: defaultModel } : {}),
    ...(defaultModel && defaultProvider ? { provider: defaultProvider } : {}),
    output: null,
    status: 'idle',
  } as TextNodeData,
});

// =============================================================================
// TextNode Component
// =============================================================================

const TextNode: React.FC<TextNodeProps> = ({ id, data, selected = false }) => {
  const { formState, settings, setField, applyForm } = useNodeForm<TextFormState>(
    id,
    definition,
    data
  );
  const { isProcessing, error, handleGenerate, regenerateItems } = useNodeRun(id, data);
  const { hasChipsConnected, promptWithChips } = useChipPreview(id, formState.prompt);
  const [isModelPickerOpen, setIsModelPickerOpen] = useState(false);
  const [showChipPreview, setShowChipPreview] = useState(true);
  const results = useOutputItems(id, data);
  // A list shows the item in view; otherwise the (possibly still streaming) output.
  const shownOutput = results.isList ? results.activeValue : data.output;
  const outputText = useMemo(() => normalizeTextOutput(shownOutput), [shownOutput]);

  const handlePromptChange = useCallback((value: string) => setField('prompt', value), [setField]);
  const closeModelPicker = useCallback(() => setIsModelPickerOpen(false), []);

  return (
    <>
      <BaseNode
        id={id}
        data={{
          ...data,
          title: 'Text',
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
          modelType="text"
          placeholder="Search for text models..."
        />
        <OutputStrip results={results} onRegenerate={regenerateItems} kind="text" />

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
          <TextNodePreview
            nodeId={id}
            outputText={outputText}
            prompt={formState.prompt || ''}
            previewPrompt={promptWithChips}
            showChipPreview={showChipPreview}
            hasChipsConnected={hasChipsConnected}
            isProcessing={isProcessing}
            onPromptChange={handlePromptChange}
            onSubmit={handleGenerate}
          />
        </div>

        <NodeErrorBanner error={error} />
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected} title="Text Settings">
        <NodeSettingsClipboard nodeType={NODE_TYPE} values={settings} onApply={applyForm} />
        {hasChipsConnected && (
          <ChipPreviewToggle
            show={showChipPreview}
            onToggle={() => setShowChipPreview(!showChipPreview)}
          />
        )}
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
          {isProcessing ? 'Generating...' : 'Generate Text'}
        </button>
      </NodeSettingsPopover>
    </>
  );
};

export default TextNode;
