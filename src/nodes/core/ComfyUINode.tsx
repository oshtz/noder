import React, { useEffect, useMemo, useRef, useState } from 'react';
import BaseNode from '../../components/BaseNode';
import { MinimalPromptInput } from '../../components/MinimalPromptInput';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import { OutputStrip } from '../../components/OutputStrip';
import {
  comfyFields,
  isComfyGraph,
  parseComfyGraph,
  type ComfyGraph,
} from '../../engine/comfyGraph';
import { useMediaSrc } from '../../hooks/useLocalMediaSrc';
import { useNodeForm } from '../../hooks/useNodeForm';
import { useNodeRun } from '../../hooks/useNodeRun';
import { useOutputItems } from '../../hooks/useOutputItems';
import { useMediaPreviewStore } from '../../stores/useMediaPreviewStore';
import { NODE_SCHEMAS } from '../nodeSchemas';
import { NodeErrorBanner } from './nodeShared';
import './ComfyUINode.css';

export const NODE_TYPE = 'comfyui';
const definition = NODE_SCHEMAS[NODE_TYPE];

type ComfyForm = {
  model: string;
  comfyGraph?: ComfyGraph;
  promptField: string;
  prompt: string;
  seedField: string;
  seed: string;
  outputId: string;
};

export const createNode = ({
  id,
  handleRemoveNode,
  position,
}: {
  id: string;
  handleRemoveNode?: (id: string) => void;
  position?: { x: number; y: number };
}) => ({
  id,
  type: NODE_TYPE,
  position: position || { x: 0, y: 0 },
  style: { width: 320, height: 280 },
  data: {
    title: definition.title,
    onRemove: handleRemoveNode,
    handles: definition.handles,
    ...definition.defaults,
    output: null,
    status: 'idle',
  },
});

interface ComfyUINodeProps {
  id: string;
  data: Record<string, unknown>;
  selected?: boolean;
}

const ComfyUINode: React.FC<ComfyUINodeProps> = ({ id, data, selected = false }) => {
  const { formState, setField, applyForm } = useNodeForm<ComfyForm>(id, definition, data);
  const { comfyGraph, model, prompt, promptField, seed, seedField, outputId } = formState;
  const fields = useMemo(
    () => (isComfyGraph(comfyGraph) ? comfyFields(comfyGraph) : null),
    [comfyGraph]
  );
  const { isProcessing, error, handleGenerate, regenerateItems } = useNodeRun(id, data);
  const results = useOutputItems(id, data);
  const { src, failed } = useMediaSrc(results.activeSource, results.activeValue);
  const setPreview = useMediaPreviewStore((state) => state.setPreview);
  useEffect(() => {
    setPreview(id, src);
    return () => setPreview(id, null);
  }, [id, src, setPreview]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const importWorkflow = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 16 * 1024 * 1024) {
      setImportError('Choose a ComfyUI API workflow smaller than 16 MiB.');
      return;
    }
    setImporting(true);
    setImportError(null);
    try {
      const graph = parseComfyGraph(JSON.parse(await file.text()));
      const { prompts, seeds, outputs } = comfyFields(graph);
      const output = outputs[0];
      if (!output) {
        setImportError('Add a Save Image or Preview Image node in ComfyUI and export again.');
        return;
      }
      applyForm({
        comfyGraph: graph,
        model: file.name,
        promptField: prompts[0]?.value ?? '',
        seedField: seeds[0]?.value ?? '',
        outputId: output.value,
        prompt: '',
        seed: '',
      });
    } catch (cause) {
      setImportError(
        cause instanceof Error && !(cause instanceof SyntaxError)
          ? cause.message
          : 'Choose a JSON workflow exported with File → Export (API) in ComfyUI.'
      );
    } finally {
      setImporting(false);
    }
  };

  const importControls = (
    <>
      <span className="plain-node-hint">
        Only import workflows you trust. In ComfyUI, use File → Export (API).
      </span>
      <button
        type="button"
        className="secondary-button nodrag"
        disabled={isProcessing || importing}
        onClick={() => fileInput.current?.click()}
      >
        {importing ? 'Importing…' : fields ? 'Replace workflow' : 'Import API workflow'}
      </button>
      {importError && (
        <div className="inspector-error" role="alert">
          {importError}
        </div>
      )}
    </>
  );

  return (
    <>
      <BaseNode
        id={id}
        data={{ ...data, title: definition.title }}
        handles={definition.handles}
        selected={selected}
        error={error}
        isLoading={isProcessing}
      >
        <input
          ref={fileInput}
          type="file"
          hidden
          accept=".json,application/json"
          aria-label="ComfyUI API workflow"
          onChange={importWorkflow}
        />
        <OutputStrip results={results} onRegenerate={regenerateItems} kind="image" />
        <div className="plain-node-body">
          {!fields ? (
            <div className="comfy-import">{importControls}</div>
          ) : (
            <>
              <div className="tool-node-preview">
                {src ? (
                  <img src={src} alt="ComfyUI result" />
                ) : (
                  <span className="plain-node-hint">
                    {isProcessing
                      ? 'Generating…'
                      : failed
                        ? 'Result file missing. Run again.'
                        : model}
                  </span>
                )}
              </div>
              {promptField && (
                <MinimalPromptInput
                  value={prompt}
                  placeholder="Blank keeps the workflow prompt"
                  isProcessing={isProcessing || importing}
                  onChange={(value) => setField('prompt', value)}
                  onSubmit={handleGenerate}
                />
              )}
            </>
          )}
        </div>
        <NodeErrorBanner error={error} />
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected && !!fields} title="ComfyUI Settings">
        {fields && (
          <>
            <span className="inspector-model">{model}</span>
            {importControls}
            {(
              [
                ['promptField', 'Prompt field', fields.prompts, promptField],
                ['seedField', 'Seed field', fields.seeds, seedField],
                ['outputId', 'Image output', fields.outputs, outputId],
              ] as const
            ).map(
              ([key, label, options, value]) =>
                options.length > 0 && (
                  <label key={key} className="schema-field">
                    <span className="schema-field--label">{label}</span>
                    <select
                      className="plain-node-input"
                      value={value}
                      onChange={(event) => {
                        const next = event.target.value;
                        if (key === 'seedField' && !next) applyForm({ seedField: '', seed: '' });
                        else setField(key, next);
                      }}
                    >
                      {key === 'seedField' && <option value="">Use workflow seed</option>}
                      {options.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )
            )}
            {seedField && (
              <label className="schema-field">
                <span className="schema-field--label">Seed override</span>
                <input
                  inputMode="numeric"
                  value={seed}
                  placeholder="Use workflow seed"
                  onChange={(event) => setField('seed', event.target.value)}
                />
              </label>
            )}
            <button
              className="primary-button"
              disabled={isProcessing || importing}
              onClick={handleGenerate}
            >
              {isProcessing ? 'Generating…' : 'Generate image'}
            </button>
          </>
        )}
      </NodeSettingsPopover>
    </>
  );
};

export default ComfyUINode;
