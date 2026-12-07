import type { Node } from '@xyflow/react';

type Sized = Pick<Node, 'width' | 'height' | 'style' | 'measured'>;

const styleSize = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/**
 * A node's size on the canvas: what React Flow measured, else the size it was
 * given, else a fallback for nodes that have not been rendered yet.
 */
export function getNodeSize(
  node: Sized,
  fallback: { width: number; height: number }
): { width: number; height: number } {
  return {
    width: node.measured?.width || node.width || styleSize(node.style?.width) || fallback.width,
    height:
      node.measured?.height || node.height || styleSize(node.style?.height) || fallback.height,
  };
}
