/**
 * Deciding whether a node's existing output can stand in for a new run.
 *
 * Each generated output is stored on the node together with the hash of the
 * request that produced it (`outputKey`). When a later run would send the
 * same request, the stored output is reused instead of generating again.
 */

/** Replicate deletes prediction output files about an hour after creation. */
const REPLICATE_OUTPUT_TTL_MS = 50 * 60 * 1000;
const EXPIRING_URL_PATTERN = /^https?:\/\/[^/]*replicate\.(delivery|com)\//i;

/** Node data; the fields read here are `output`, `outputs`, `outputKey` and `lastRunAt`. */
export type ReusableNodeData = Record<string, unknown>;

export interface ReuseOptions {
  /** The user explicitly asked for this node to run again. */
  forced?: boolean;
  /**
   * Accept an output with no recorded request hash. Used for upstream nodes
   * of a single-node run: the user is working from the result they can see.
   */
  allowUnkeyed?: boolean;
  /** The executor can verify an expired URL against its saved copy. */
  checkExpiry?: boolean;
  now?: number;
}

export function getStoredValues(data: ReusableNodeData | undefined): string[] {
  if (!data) return [];
  if (Array.isArray(data.outputs)) {
    const values = data.outputs.filter((v): v is string => typeof v === 'string' && v !== '');
    if (values.length > 0) return values;
  }
  return typeof data.output === 'string' && data.output !== '' ? [data.output] : [];
}

/** True when a stored media URL has probably been deleted by the provider. */
export function isLikelyExpired(values: string[], lastRunAt: unknown, now = Date.now()): boolean {
  if (!values.some((value) => EXPIRING_URL_PATTERN.test(value))) return false;
  if (typeof lastRunAt !== 'number') return true;
  return now - lastRunAt > REPLICATE_OUTPUT_TTL_MS;
}

/**
 * Return the stored output values if they are still valid for `requestKey`,
 * otherwise null (the node has to run).
 */
export function getReusableValues(
  data: ReusableNodeData | undefined,
  requestKey: string,
  options: ReuseOptions = {}
): string[] | null {
  if (options.forced) return null;

  const values = getStoredValues(data);
  if (values.length === 0) return null;
  if (options.checkExpiry !== false && isLikelyExpired(values, data?.lastRunAt, options.now)) {
    return null;
  }

  const storedKey = typeof data?.outputKey === 'string' ? data.outputKey : null;
  if (storedKey) return storedKey === requestKey ? values : null;
  return options.allowUnkeyed ? values : null;
}
