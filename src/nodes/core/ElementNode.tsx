/**
 * ElementNode - a named character, product or style: a description plus
 * reference images. Connect it to any image or video node to keep that
 * subject consistent, and write @Name in a prompt to place it.
 */

import React, { useCallback, useRef, useState, ChangeEvent } from 'react';
import BaseNode from '../../components/BaseNode';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import { SchemaForm } from '../../components/SchemaForm';
import { getNodeSchema, NodeSchemaDefinition } from '../nodeSchemas';
import { useNodeForm } from '../../hooks/useNodeForm';
import { useNodeRun } from '../../hooks/useNodeRun';
import { useLocalMediaSrc } from '../../hooks/useLocalMediaSrc';
import { updateNodeData } from '../../utils/nodeData';
import { saveUploadedFile } from '../../utils/uploads';
import { getErrorMessage } from '../../engine/errors';
import { NodeErrorBanner } from './nodeShared';

export const NODE_TYPE = 'element';
const definition = getNodeSchema(NODE_TYPE) as NodeSchemaDefinition;
const handles = definition?.handles || [];
const MAX_IMAGES = 6;

interface ElementFormState extends Record<string, unknown> {
  name: string;
  description: string;
}

interface ElementNodeProps {
  id: string;
  data: Record<string, unknown>;
  selected?: boolean;
}

interface CreateElementNodeParams {
  id: string;
  handleRemoveNode?: (id: string) => void;
  position?: { x: number; y: number };
}

export const createNode = ({ id, handleRemoveNode, position }: CreateElementNodeParams) => ({
  id,
  type: NODE_TYPE,
  position: position || { x: 0, y: 0 },
  style: { width: 280, height: 260 },
  data: {
    title: 'Element',
    onRemove: handleRemoveNode,
    handles,
    ...definition.defaults,
    images: [] as string[],
  },
});

const ElementImage: React.FC<{ path: string; onRemove: () => void }> = ({ path, onRemove }) => {
  const { src } = useLocalMediaSrc(path);
  return (
    <div className="element-node-image">
      {src && <img src={src} alt="Reference" draggable={false} />}
      <button
        type="button"
        className="element-node-remove nodrag"
        aria-label="Remove reference image"
        title="Remove"
        onClick={onRemove}
      >
        ×
      </button>
    </div>
  );
};

const ElementNode: React.FC<ElementNodeProps> = ({ id, data, selected = false }) => {
  const { formState, setField, applyForm } = useNodeForm<ElementFormState>(id, definition, data);
  const { isProcessing, error } = useNodeRun(id, data);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const images = (Array.isArray(data.images) ? data.images : []).filter(
    (image): image is string => typeof image === 'string' && image !== ''
  );

  // What the node holds right now, for saves that finish after a later pick.
  const imagesRef = useRef(images);
  imagesRef.current = images;

  const setImages = useCallback(
    (next: string[]) => {
      imagesRef.current = next;
      updateNodeData(id, { images: next }, { history: true });
    },
    [id]
  );

  const handleFiles = useCallback(
    async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
      const files = Array.from(event.target.files || []).filter((file) =>
        file.type.startsWith('image/')
      );
      event.target.value = '';
      if (files.length === 0) return;
      setUploadError(null);
      const saved: string[] = [];
      try {
        for (const file of files.slice(0, MAX_IMAGES - imagesRef.current.length)) {
          saved.push(await saveUploadedFile(file));
        }
      } catch (uploadFailure) {
        setUploadError(`Could not add the image: ${getErrorMessage(uploadFailure)}`);
      }
      // Images that were saved are kept, also when a later one failed.
      if (saved.length > 0) {
        setImages([...imagesRef.current, ...saved].slice(0, MAX_IMAGES));
      }
    },
    [setImages]
  );

  return (
    <>
      <BaseNode
        id={id}
        data={{ ...data, title: 'Element' }}
        handles={handles}
        selected={selected}
        error={error}
        isLoading={isProcessing}
      >
        <div className="plain-node-body">
          <input
            className="plain-node-input nodrag"
            aria-label="Element name"
            placeholder="Name (use @Name in prompts)"
            value={formState.name || ''}
            onChange={(event: ChangeEvent<HTMLInputElement>) =>
              setField('name', event.target.value)
            }
          />
          <textarea
            className="plain-node-textarea nodrag nowheel"
            aria-label="Element description"
            placeholder="What it looks like: this is added to every connected prompt"
            value={formState.description || ''}
            onChange={(event: ChangeEvent<HTMLTextAreaElement>) =>
              setField('description', event.target.value)
            }
          />
          <div className="element-node-images" aria-label="Reference images">
            {images.map((path, index) => (
              <ElementImage
                key={path}
                path={path}
                onRemove={() => setImages(images.filter((_, at) => at !== index))}
              />
            ))}
            {images.length < MAX_IMAGES && (
              <button
                type="button"
                className="element-node-add nodrag"
                aria-label="Add reference image"
                title="Add reference image"
                onClick={() => fileInputRef.current?.click()}
              >
                +
              </button>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              style={{ display: 'none' }}
              onChange={handleFiles}
              aria-label="Select reference images"
            />
          </div>
        </div>
        <NodeErrorBanner error={error || uploadError} />
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected} title="Element Settings">
        <SchemaForm definition={definition} values={formState} onChange={applyForm} />
        <p className="plain-node-hint" style={{ marginTop: 12 }}>
          Connect the element to an image or video node. Its description is added to the prompt, and
          its images are sent as references when the model takes them. An image connected to the
          element&apos;s input (a generated character sheet, for example) counts as a reference too.
        </p>
      </NodeSettingsPopover>
    </>
  );
};

export default ElementNode;
