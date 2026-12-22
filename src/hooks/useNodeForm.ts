/**
 * Form state for a node's settings, read straight from the node's data.
 *
 * There is no local copy: the form shows what is in app state and every edit
 * is written back with `updateNodeData`, so runs, saves and undo always see
 * what the user sees.
 */

import { useCallback, useMemo, useRef } from 'react';
import type { NodeSchemaDefinition } from '../nodes/nodeSchemas';
import { modelBadge, updateNodeData } from '../utils/nodeData';

/** Fields of a node's data that are never part of its settings form. */
const RUNTIME_KEYS = new Set([
  'onRemove',
  'onMetadataClick',
  'handles',
  'title',
  'customTitle',
  'metadata',
  'provider',
  'output',
  'outputs',
  'outputKey',
  'outputIsList',
  'outputItemKeys',
  'outputFiles',
  'outputTimes',
  'pendingBatch',
  'pendingJobs',
  'selectedOutputIndex',
  'runProgress',
  'resolvedItems',
  'uploads',
  'error',
  'isProcessing',
  'isStreaming',
  'status',
  'lastRunAt',
  'lastRunDurationMs',
  'executionOrder',
  'convertedSrc',
  'replicateFileId',
  'replicateUrl',
  'replicateExpiresAt',
  'uploadedMediaPath',
]);

/**
 * Defaults overlaid with the node's data. Unlike a strict parse, a value that
 * fails validation (a number mid-edit, say) stays visible instead of
 * resetting the whole form to defaults.
 */
export function deriveFormState<TForm extends Record<string, unknown>>(
  definition: NodeSchemaDefinition,
  data: Record<string, unknown> | null | undefined
): TForm {
  const merged: Record<string, unknown> = { ...definition.defaults };
  Object.entries(data || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null) merged[key] = value;
  });
  const parsed = definition.zod.safeParse(merged);
  return (parsed.success ? parsed.data : merged) as TForm;
}

/**
 * A changed model also changes the header badge, and drops the remembered
 * provider (unless the same change names one) so it is worked out again.
 */
function withModelBadge(changes: Record<string, unknown>): Record<string, unknown> {
  if (typeof changes.model === 'string') {
    return {
      ...changes,
      metadata: modelBadge(changes.model),
      ...('provider' in changes ? {} : { provider: null }),
    };
  }
  return changes;
}

/** The settings a user can copy from one node to another. */
export function pickSettings(formState: Record<string, unknown>): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  Object.entries(formState).forEach(([key, value]) => {
    if (RUNTIME_KEYS.has(key) || typeof value === 'function') return;
    settings[key] = value;
  });
  return settings;
}

export interface UseNodeFormResult<TForm> {
  formState: TForm;
  /** `formState` without run results and other non-setting fields (for copy/paste). */
  settings: Record<string, unknown>;
  /** Change one field (a user edit: recorded for undo). */
  setField: (key: string, value: unknown) => void;
  /** Apply a whole form (SchemaForm change, pasted settings); only differences are written. */
  applyForm: (next: Record<string, unknown>) => void;
}

export function useNodeForm<TForm extends Record<string, unknown>>(
  nodeId: string,
  definition: NodeSchemaDefinition,
  data: Record<string, unknown>
): UseNodeFormResult<TForm> {
  const formState = useMemo(() => deriveFormState<TForm>(definition, data), [definition, data]);
  const settings = useMemo(() => pickSettings(formState), [formState]);
  const formRef = useRef(formState);
  formRef.current = formState;

  const setField = useCallback(
    (key: string, value: unknown): void => {
      updateNodeData(nodeId, withModelBadge({ [key]: value }), { history: true });
    },
    [nodeId]
  );

  const applyForm = useCallback(
    (next: Record<string, unknown>): void => {
      const current = formRef.current as Record<string, unknown>;
      const changes: Record<string, unknown> = {};
      Object.entries(next || {}).forEach(([key, value]) => {
        if (RUNTIME_KEYS.has(key) || typeof value === 'function') return;
        if (!Object.is(current[key], value)) changes[key] = value;
      });
      if (Object.keys(changes).length > 0) {
        updateNodeData(nodeId, withModelBadge(changes), { history: true });
      }
    },
    [nodeId]
  );

  return { formState, settings, setField, applyForm };
}
