/**
 * ListNode - turns text into a list. Every node after it runs once per item,
 * so one shot list becomes many frames, clips or lines of voiceover.
 */

import React, { useMemo, ChangeEvent } from 'react';
import BaseNode from '../../components/BaseNode';
import { SchemaForm } from '../../components/SchemaForm';
import { NodeSettingsPopover } from '../../components/NodeSettingsPopover';
import { getNodeSchema, NodeSchemaDefinition } from '../nodeSchemas';
import { useNodeForm } from '../../hooks/useNodeForm';
import { useNodeRun } from '../../hooks/useNodeRun';
import { useHasIncomingConnection } from '../../hooks/useConnectedChips';
import {
  clampListItems,
  getListLimit,
  parseListText,
  type ListSplitMode,
} from '../../engine/values';
import { NodeErrorBanner } from './nodeShared';

export const NODE_TYPE = 'list';
const definition = getNodeSchema(NODE_TYPE) as NodeSchemaDefinition;
const handles = definition?.handles || [];

interface ListFormState extends Record<string, unknown> {
  items: string;
  mode: string;
  maxItems: number;
  template: string;
}

interface ListNodeProps {
  id: string;
  data: Record<string, unknown>;
  selected?: boolean;
}

interface CreateListNodeParams {
  id: string;
  handleRemoveNode?: (id: string) => void;
  position?: { x: number; y: number };
}

export const createNode = ({ id, handleRemoveNode, position }: CreateListNodeParams) => ({
  id,
  type: NODE_TYPE,
  position: position || { x: 0, y: 0 },
  style: { width: 280, height: 240 },
  data: {
    title: 'List',
    onRemove: handleRemoveNode,
    handles,
    ...definition.defaults,
  },
});

const ListNode: React.FC<ListNodeProps> = ({ id, data, selected = false }) => {
  const { formState, setField, applyForm } = useNodeForm<ListFormState>(id, definition, data);
  const { isProcessing, error } = useNodeRun(id, data);
  const isConnected = useHasIncomingConnection(id);

  const typedItems = useMemo(
    () =>
      clampListItems(
        parseListText(formState.items || '', (formState.mode || 'auto') as ListSplitMode),
        formState.maxItems
      ),
    [formState.items, formState.mode, formState.maxItems]
  );
  const listLimit = getListLimit(formState.maxItems);
  const resolvedItems = Array.isArray(data.resolvedItems)
    ? (data.resolvedItems as unknown[]).filter((item): item is string => typeof item === 'string')
    : [];

  return (
    <>
      <BaseNode
        id={id}
        data={{ ...data, title: 'List' }}
        handles={handles}
        selected={selected}
        error={error}
        isLoading={isProcessing}
      >
        <div className="plain-node-body">
          {isConnected ? (
            resolvedItems.length > 0 ? (
              <>
                <span className="plain-node-hint">
                  {resolvedItems.length === 1 ? '1 item' : `${resolvedItems.length} items`} from the
                  connected text
                </span>
                <ol className="list-node-items nowheel" aria-label="List items">
                  {resolvedItems.map((item, index) => (
                    <li key={`${index}-${item.slice(0, 16)}`}>{item}</li>
                  ))}
                </ol>
              </>
            ) : (
              <span className="plain-node-hint">
                The connected text is split into items when the workflow runs. Nodes after this one
                run once per item.
              </span>
            )
          ) : (
            <>
              <textarea
                className="plain-node-textarea nodrag nowheel"
                aria-label="List items, one per line"
                placeholder={'One item per line\nEach one runs the next nodes once'}
                value={formState.items || ''}
                onChange={(event: ChangeEvent<HTMLTextAreaElement>) =>
                  setField('items', event.target.value)
                }
              />
              <span className="plain-node-hint">
                {typedItems.length === 1 ? '1 item' : `${typedItems.length} items`}
                {typedItems.length >= listLimit ? ` (the maximum is ${listLimit})` : ''}
              </span>
            </>
          )}
        </div>
        <NodeErrorBanner error={error} />
      </BaseNode>

      <NodeSettingsPopover nodeId={id} isOpen={selected} title="List Settings">
        <SchemaForm definition={definition} values={formState} onChange={applyForm} />
      </NodeSettingsPopover>
    </>
  );
};

export default ListNode;
