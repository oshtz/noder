/**
 * DAG-based Workflow Runner
 *
 * Executes workflow nodes in topological order based on edges,
 * supporting parallel execution and proper error handling.
 */

import type { Node, Edge } from '@xyflow/react';

// =============================================================================
// Types
// =============================================================================

/** Dependent node information from the graph */
export interface GraphDependent {
  targetId: string;
  sourceHandle: string | null | undefined;
  targetHandle: string | null | undefined;
}

/** Graph structure built from edges */
export interface DependencyGraph {
  /** Map of node ID to list of dependent nodes */
  graph: Record<string, GraphDependent[]>;
  /** Map of node ID to count of incoming edges */
  inDegree: Record<string, number>;
  /** Map of node ID to list of node IDs it depends on */
  dependencies: Record<string, string[]>;
}

/** Input data with source metadata */
export interface InputDataWithMeta {
  value?: unknown;
  sourceNode: string;
  sourceHandle: string | null | undefined;
  [key: string]: unknown;
}

/** Node inputs - single connection returns object, multiple returns array */
export type NodeInputs = Record<string, InputDataWithMeta | InputDataWithMeta[]>;

/** Node outputs stored by handle name */
export type NodeOutputs = Record<string, Record<string, unknown>>;

/**
 * Build a dependency graph from edges
 * @param nodes - Array of workflow nodes
 * @param edges - Array of workflow edges
 * @returns Dependency graph structure
 */
export function buildDependencyGraph(nodes: Node[], edges: Edge[]): DependencyGraph {
  const graph: Record<string, GraphDependent[]> = {};
  const inDegree: Record<string, number> = {};
  const dependencies: Record<string, string[]> = {};

  // Initialize all nodes
  nodes.forEach((node) => {
    graph[node.id] = [];
    inDegree[node.id] = 0;
    dependencies[node.id] = [];
  });

  // Build graph from edges
  edges.forEach((edge) => {
    // Source node produces output that target node consumes
    if (!graph[edge.source]) {
      graph[edge.source] = [];
    }
    graph[edge.source]?.push({
      targetId: edge.target,
      sourceHandle: edge.sourceHandle,
      targetHandle: edge.targetHandle,
    });

    inDegree[edge.target] = (inDegree[edge.target] ?? 0) + 1;

    if (!dependencies[edge.target]) {
      dependencies[edge.target] = [];
    }
    if (!dependencies[edge.target]?.includes(edge.source)) {
      dependencies[edge.target]?.push(edge.source);
    }
  });

  return { graph, inDegree, dependencies };
}

/**
 * Topologically sort nodes for execution
 * @param nodes - Array of workflow nodes
 * @param graph - Dependency graph
 * @param inDegree - In-degree map
 * @returns Array of execution layers (each layer can execute in parallel)
 */
export function topologicalSort(
  nodes: Node[],
  graph: Record<string, GraphDependent[]>,
  inDegree: Record<string, number>
): Node[][] {
  const layers: Node[][] = [];
  const visited = new Set<string>();
  const remaining = new Map<string, number>(Object.entries(inDegree));

  while (visited.size < nodes.length) {
    // Find all nodes with no remaining dependencies
    const currentLayer = nodes.filter(
      (node) => !visited.has(node.id) && (remaining.get(node.id) || 0) === 0
    );

    if (currentLayer.length === 0) {
      // Cyclic dependency detected
      const unvisited = nodes.filter((n) => !visited.has(n.id));
      throw new Error(
        `Cyclic dependency detected. Cannot execute nodes: ${unvisited.map((n) => n.id).join(', ')}`
      );
    }

    layers.push(currentLayer);

    // Mark as visited and update in-degrees
    currentLayer.forEach((node) => {
      visited.add(node.id);
      const dependents = graph[node.id] || [];
      dependents.forEach((dep) => {
        const current = remaining.get(dep.targetId) || 0;
        remaining.set(dep.targetId, Math.max(0, current - 1));
      });
    });
  }

  return layers;
}

/**
 * Get input data for a node from its dependencies
 * Supports multiple connections to the same handle (collected as arrays)
 * @param node - Target node
 * @param edges - Workflow edges
 * @param nodes - All nodes
 * @param nodeOutputs - Map of node outputs
 * @returns Map of handle -> data (or array of data for multiple connections)
 */
export function getNodeInputs(
  node: Node,
  edges: Edge[],
  nodes: Node[],
  nodeOutputs: NodeOutputs
): NodeInputs {
  const inputs: NodeInputs = {};
  const inputsByHandle: Record<string, InputDataWithMeta[]> = {};

  const incomingEdges = edges.filter((e) => e.target === node.id);

  incomingEdges.forEach((edge) => {
    const sourceNode = nodes.find((n) => n.id === edge.source);
    if (!sourceNode) return;

    const sourceOutput = nodeOutputs[edge.source];
    if (!sourceOutput) return;

    // Get the output from the specific handle
    const handleKey = edge.sourceHandle || 'default';
    let outputData = (sourceOutput[handleKey] || sourceOutput.default) as
      | Record<string, unknown>
      | undefined;

    // Older workflows name the handle differently from the output key (for
    // example `video-out` vs `out`). A node with a single output is unambiguous.
    if (!outputData) {
      const payloads = Object.values(sourceOutput).filter(
        (value) => value && typeof value === 'object' && 'value' in (value as object)
      );
      if (payloads.length === 1) {
        outputData = payloads[0] as Record<string, unknown>;
      }
    }

    if (!outputData) return;

    const dataWithMeta: InputDataWithMeta = {
      ...outputData,
      sourceNode: edge.source,
      sourceHandle: edge.sourceHandle,
    };

    // Track connections per handle for array support
    const targetHandle = edge.targetHandle || 'default';
    if (!inputsByHandle[targetHandle]) {
      inputsByHandle[targetHandle] = [];
    }
    inputsByHandle[targetHandle].push(dataWithMeta);
  });

  // Convert to final format: single connection = object, multiple = array
  Object.entries(inputsByHandle).forEach(([handle, connections]) => {
    if (connections.length === 1 && connections[0]) {
      inputs[handle] = connections[0];
    } else if (connections.length > 1) {
      // Multiple connections - keep as array
      inputs[handle] = connections;
    }
  });

  return inputs;
}
