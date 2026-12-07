/**
 * Hook for managing Replicate model schema fetching and dynamic field generation.
 * Handles schema loading, error states, and default value application.
 */

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  fetchModelSchema,
  clearSchemaCache,
  type NormalizedSchema,
} from '../utils/replicateSchemaCache';
import { clearFalSchemaCache, fetchFalSchema } from '../utils/falSchema';
import {
  buildDynamicFieldsFromSchema,
  mergeDefinitionFields,
  DynamicField,
  ModelSchema,
} from '../utils/schemaFieldBuilder';
import type { SchemaStatus } from '../types/imageNode';
import { updateNodeData } from '../utils/nodeData';
import type { NodeSchemaDefinition } from '../nodes/nodeSchemas';

import { logger } from '../utils/logger';
import { isTauriRuntime } from '../utils/runtime';
interface UseImageNodeSchemaOptions {
  nodeId: string;
  modelId: string;
  definition: NodeSchemaDefinition;
  data: Record<string, unknown>;
  /** False for providers that publish no per-model input schema. */
  enabled?: boolean;
  /** Where the schema is read from. Replicate and fal.ai publish one per model. */
  provider?: 'replicate' | 'fal';
}

/** The model's input schema, or null when the provider has none for it. */
const loadSchema = (
  provider: 'replicate' | 'fal',
  modelId: string
): Promise<NormalizedSchema | null> =>
  provider === 'fal' ? fetchFalSchema(modelId) : fetchModelSchema(modelId);

interface UseImageNodeSchemaResult {
  dynamicFields: DynamicField[];
  schemaStatus: SchemaStatus;
  schemaError: string | null;
  activeDefinition: NodeSchemaDefinition & { allowPassthrough?: boolean };
  refreshSchema: () => void;
}

/**
 * Hook for fetching and managing Replicate model schemas.
 * Automatically fetches schema when model changes and builds dynamic form fields.
 */
export function useImageNodeSchema({
  nodeId,
  modelId,
  definition,
  data,
  enabled = true,
  provider = 'replicate',
}: UseImageNodeSchemaOptions): UseImageNodeSchemaResult {
  // Read the latest data when the schema arrives without refetching on every edit.
  const dataRef = useRef(data);
  dataRef.current = data;

  const [dynamicFields, setDynamicFields] = useState<DynamicField[]>([]);
  const [schemaStatus, setSchemaStatus] = useState<SchemaStatus>('idle');
  const [schemaError, setSchemaError] = useState<string | null>(null);

  // Fetch schema when model changes
  useEffect(() => {
    let isCancelled = false;
    const trimmedModelId = modelId?.trim();

    if (!trimmedModelId || !enabled) {
      setDynamicFields([]);
      setSchemaStatus('idle');
      setSchemaError(null);
      return undefined;
    }

    if (!isTauriRuntime()) {
      setDynamicFields([]);
      setSchemaStatus('idle');
      setSchemaError(null);
      return undefined;
    }

    setSchemaStatus('loading');
    setSchemaError(null);

    loadSchema(provider, trimmedModelId)
      .then((schema) => {
        if (isCancelled) return;
        if (!schema) {
          setDynamicFields([]);
          setSchemaStatus('idle');
          return;
        }
        const modelSchema = schema as unknown as ModelSchema;
        const nextFields = buildDynamicFieldsFromSchema(modelSchema);
        setDynamicFields(nextFields);
        setSchemaStatus('loaded');

        // Apply default values from schema
        if (nextFields.length) {
          const defaults: Record<string, unknown> = {};
          nextFields.forEach((field) => {
            if (field.default !== undefined) {
              defaults[field.key] = field.default;
            }
          });

          // Fill in schema defaults for settings the node does not have yet.
          const current = dataRef.current;
          const missing: Record<string, unknown> = {};
          Object.entries(defaults).forEach(([key, value]) => {
            if (current[key] === undefined || current[key] === null || current[key] === '') {
              missing[key] = value;
            }
          });
          if (Object.keys(missing).length) {
            updateNodeData(nodeId, missing);
          }
        }
      })
      .catch((err: Error) => {
        if (isCancelled) return;
        setDynamicFields([]);
        setSchemaStatus('error');
        setSchemaError(err?.message || 'Failed to load model schema.');
      });

    return () => {
      isCancelled = true;
    };
  }, [nodeId, modelId, enabled, provider]);

  // Build merged definition with dynamic fields
  const activeDefinition = useMemo(() => {
    if (!dynamicFields.length) return definition;
    return {
      ...definition,
      fields: mergeDefinitionFields((definition.fields || []) as DynamicField[], dynamicFields),
      allowPassthrough: true,
    };
  }, [dynamicFields, definition]);

  // Refresh schema function
  const refreshSchema = useCallback(() => {
    const trimmedModelId = modelId?.trim();
    if (!trimmedModelId) return;
    if (!isTauriRuntime()) return;

    logger.debug('[useImageNodeSchema] Clearing schema cache and refetching for:', trimmedModelId);
    clearSchemaCache();
    clearFalSchemaCache();
    setSchemaStatus('loading');
    setDynamicFields([]);

    loadSchema(provider, trimmedModelId)
      .then((schema) => {
        logger.debug('[useImageNodeSchema] Refetched schema:', schema);
        if (!schema) {
          setSchemaStatus('idle');
          return;
        }
        const nextFields = buildDynamicFieldsFromSchema(schema as unknown as ModelSchema);
        logger.debug('[useImageNodeSchema] Built dynamic fields:', nextFields);
        setDynamicFields(nextFields);
        setSchemaStatus('loaded');
      })
      .catch((err: Error) => {
        logger.error('[useImageNodeSchema] Schema refetch failed:', err);
        setSchemaStatus('error');
        setSchemaError(err?.message || 'Failed to load model schema.');
      });
  }, [modelId, provider]);

  return {
    dynamicFields,
    schemaStatus,
    schemaError,
    activeDefinition: activeDefinition as NodeSchemaDefinition & { allowPassthrough?: boolean },
    refreshSchema,
  };
}
