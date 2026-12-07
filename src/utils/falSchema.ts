/**
 * Input schemas for fal.ai models.
 *
 * fal.ai publishes an OpenAPI document per endpoint. Reading it tells us what
 * a model calls its prompt, start frame, reference images and so on, instead
 * of guessing from naming conventions.
 */

import { invoke } from '@tauri-apps/api/core';
import { normalizeSchema, type NormalizedSchema } from './replicateSchemaCache';
import { logger } from './logger';

type OpenApiDocument = {
  paths?: Record<
    string,
    {
      post?: {
        requestBody?: { content?: Record<string, { schema?: { $ref?: string } }> };
      };
    }
  >;
  components?: { schemas?: Record<string, unknown> };
};

/** null = looked up and not available; kept so a run does not ask again. */
const cache = new Map<string, NormalizedSchema | null>();

const refName = (ref: string | undefined): string | null => {
  const match = typeof ref === 'string' ? ref.match(/^#\/components\/schemas\/(.+)$/) : null;
  return match ? match[1] : null;
};

/** Name of the schema that describes the endpoint's request body. */
export function findFalInputSchemaName(document: OpenApiDocument): string | null {
  const schemas = document?.components?.schemas || {};
  for (const pathItem of Object.values(document?.paths || {})) {
    const content = pathItem?.post?.requestBody?.content || {};
    const name = refName(content['application/json']?.schema?.$ref);
    if (name && schemas[name]) return name;
  }
  return Object.keys(schemas).find((name) => /Input$/.test(name)) || null;
}

export function normalizeFalSchema(document: unknown, endpoint: string): NormalizedSchema | null {
  if (!document || typeof document !== 'object') return null;
  const inputName = findFalInputSchemaName(document as OpenApiDocument);
  if (!inputName) return null;
  const schema = normalizeSchema(document as Parameters<typeof normalizeSchema>[0], endpoint, {
    input: inputName,
    output: inputName.replace(/Input$/, 'Output'),
  });
  return Object.keys(schema.inputs).length > 0 ? schema : null;
}

/**
 * The input schema of a fal.ai endpoint, or null when it cannot be read (the
 * caller then falls back to fal.ai's common field names).
 */
export async function fetchFalSchema(endpoint: string): Promise<NormalizedSchema | null> {
  if (cache.has(endpoint)) return cache.get(endpoint) ?? null;

  let schema: NormalizedSchema | null = null;
  try {
    const document = await invoke<unknown>('fal_model_schema', { model: endpoint });
    schema = normalizeFalSchema(document, endpoint);
  } catch (error) {
    logger.warn(`[FalSchema] Could not read the schema of ${endpoint}:`, error);
  }
  cache.set(endpoint, schema);
  return schema;
}

export function clearFalSchemaCache(): void {
  cache.clear();
}
