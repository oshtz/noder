/**
 * Chip helpers shared by the chip node, the nodes that consume chips and the
 * workflow executor.
 */

/** The id used in `__ID__` placeholders: the chip's own id, or one derived from the node id. */
export function getEffectiveChipId(nodeId: string, chipId: unknown): string {
  if (typeof chipId === 'string' && chipId) return chipId;
  return nodeId
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 8)
    .toUpperCase();
}

/** Replace `__CHIPID__` placeholders (case-insensitive) with chip content. */
export function replaceChipPlaceholders(
  prompt: string,
  chipValues: Record<string, string>
): string {
  if (!prompt || !chipValues || Object.keys(chipValues).length === 0) {
    return prompt;
  }
  let result = prompt;
  Object.entries(chipValues).forEach(([chipId, value]) => {
    const escaped = chipId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    result = result.replace(new RegExp(`__${escaped}__`, 'gi'), () => value);
  });
  return result;
}
