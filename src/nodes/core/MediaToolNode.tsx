/**
 * Local media tools: extract a frame, join clips, add audio, trim.
 *
 * These run ffmpeg on this machine instead of calling a provider. One
 * component serves all four; the node type decides what it does.
 */

import React, { MouseEvent } from 'react';
import BaseNode from '../../components/BaseNode';
import { SchemaForm } from '../../components/SchemaForm';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import { OutputStrip } from '../../components/OutputStrip';
import { getNodeSchema, NodeSchemaDefinition } from '../nodeSchemas';
import { useNodeForm } from '../../hooks/useNodeForm';
import { useNodeRun } from '../../hooks/useNodeRun';
import { useOutputItems } from '../../hooks/useOutputItems';
import { useMediaSrc } from '../../hooks/useLocalMediaSrc';
import {
  ADD_AUDIO_TYPE,
  EXTRACT_FRAME_TYPE,
  JOIN_CLIPS_TYPE,
  TOOL_DEFINITIONS,
  TRIM_CLIP_TYPE,
  type ToolNodeType,
} from '../../engine/tools';
import { NodeErrorBanner } from './nodeShared';

export const TOOL_TYPES: ToolNodeType[] = [
  EXTRACT_FRAME_TYPE,
  JOIN_CLIPS_TYPE,
  ADD_AUDIO_TYPE,
  TRIM_CLIP_TYPE,
];

interface MediaToolNodeProps {
  id: string;
  type?: string;
  data: Record<string, unknown>;
  selected?: boolean;
}

interface CreateToolNodeParams {
  id: string;
  handleRemoveNode?: (id: string) => void;
  position?: { x: number; y: number };
}

const schemaOf = (type: string): NodeSchemaDefinition =>
  getNodeSchema(type) as NodeSchemaDefinition;

export const createToolNode =
  (type: ToolNodeType) =>
  ({ id, handleRemoveNode, position }: CreateToolNodeParams) => {
    const definition = schemaOf(type);
    return {
      id,
      type,
      position: position || { x: 0, y: 0 },
      style: { width: 260, height: 220 },
      data: {
        title: TOOL_DEFINITIONS[type].title,
        onRemove: handleRemoveNode,
        handles: definition.handles,
        ...definition.defaults,
        output: null,
      },
    };
  };

/** ffmpeg is not installed: say what to do instead of showing a raw error. */
const describeToolError = (error: string | null): string | null => {
  if (!error) return null;
  if (error.includes('FFMPEG_NOT_FOUND')) {
    return 'ffmpeg was not found on this computer. Install it (ffmpeg.org) or set its path in Settings, then run again.';
  }
  return error;
};

const MediaToolNode: React.FC<MediaToolNodeProps> = ({ id, type, data, selected = false }) => {
  const toolType = (type && type in TOOL_DEFINITIONS ? type : EXTRACT_FRAME_TYPE) as ToolNodeType;
  const tool = TOOL_DEFINITIONS[toolType];
  const definition = schemaOf(toolType);
  const { formState, applyForm } = useNodeForm<Record<string, unknown>>(id, definition, data);
  const { isProcessing, error, handleGenerate } = useNodeRun(id, data);
  const results = useOutputItems(id, data);
  const { src, isLoading, failed } = useMediaSrc(results.activeSource, results.activeValue);
  const message = describeToolError(error);

  return (
    <>
      <BaseNode
        id={id}
        data={{ ...data, title: tool.title }}
        handles={definition.handles}
        selected={selected}
        error={message}
        isLoading={isProcessing}
      >
        <OutputStrip results={results} kind={tool.outputType} />
        <div className="plain-node-body">
          <div className="tool-node-preview">
            {src && tool.outputType === 'image' && <img src={src} alt={`${tool.title} result`} />}
            {src && tool.outputType === 'video' && (
              <video src={src} controls className="nodrag" aria-label={`${tool.title} result`} />
            )}
            {!src && (
              <span className="plain-node-hint" style={{ padding: 12, textAlign: 'center' }}>
                {isProcessing
                  ? 'Working...'
                  : isLoading
                    ? 'Loading result...'
                    : failed
                      ? 'The result file is no longer on disk. Run the node again.'
                      : tool.description}
              </span>
            )}
          </div>
        </div>
        <NodeErrorBanner error={message} />
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected} title={`${tool.title} Settings`}>
        <p className="plain-node-hint" style={{ marginBottom: 12 }}>
          {tool.description} Runs on this computer with ffmpeg.
        </p>
        <SchemaForm definition={definition} values={formState} onChange={applyForm} />
        <button
          className="primary-button"
          onClick={(event: MouseEvent<HTMLButtonElement>) => {
            event.preventDefault();
            handleGenerate();
          }}
          disabled={isProcessing}
          style={{ marginTop: 12, width: '100%' }}
        >
          {isProcessing ? 'Working...' : `Run ${tool.title}`}
        </button>
      </NodeSettingsPopover>
    </>
  );
};

export default MediaToolNode;
