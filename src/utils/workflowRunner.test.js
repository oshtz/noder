import { describe, expect, it } from 'vitest';
import { buildDependencyGraph, topologicalSort, getNodeInputs } from './workflowRunner';

describe('buildDependencyGraph', () => {
  it('initializes graph, inDegree, and dependencies for nodes', () => {
    const nodes = [{ id: 'a' }, { id: 'b' }];
    const edges = [];

    const { graph, inDegree, dependencies } = buildDependencyGraph(nodes, edges);

    expect(graph).toEqual({ a: [], b: [] });
    expect(inDegree).toEqual({ a: 0, b: 0 });
    expect(dependencies).toEqual({ a: [], b: [] });
  });

  it('adds edges and tracks dependency metadata', () => {
    const nodes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const edges = [
      { source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'in' },
      { source: 'a', target: 'c', sourceHandle: 'out', targetHandle: 'in' },
      { source: 'b', target: 'c', sourceHandle: 'out', targetHandle: 'in2' },
    ];

    const { graph, inDegree, dependencies } = buildDependencyGraph(nodes, edges);

    expect(graph.a.map((edge) => edge.targetId)).toEqual(['b', 'c']);
    expect(graph.b.map((edge) => edge.targetId)).toEqual(['c']);
    expect(graph.c).toEqual([]);

    expect(inDegree).toEqual({ a: 0, b: 1, c: 2 });
    expect(dependencies.b).toEqual(['a']);
    expect(dependencies.c).toEqual(['a', 'b']);
  });
});

describe('topologicalSort', () => {
  it('returns execution layers in dependency order', () => {
    const nodes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const edges = [
      { source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'in' },
      { source: 'b', target: 'c', sourceHandle: 'out', targetHandle: 'in' },
    ];

    const { graph, inDegree } = buildDependencyGraph(nodes, edges);
    const layers = topologicalSort(nodes, graph, inDegree);

    const layerIds = layers.map((layer) => layer.map((node) => node.id));
    expect(layerIds).toEqual([['a'], ['b'], ['c']]);
  });

  it('groups independent nodes into the same layer', () => {
    const nodes = [{ id: 'a' }, { id: 'b' }];
    const { graph, inDegree } = buildDependencyGraph(nodes, []);
    const layers = topologicalSort(nodes, graph, inDegree);

    const layerIds = layers.map((layer) => layer.map((node) => node.id));
    expect(layerIds).toEqual([['a', 'b']]);
  });

  it('throws on cyclic dependencies', () => {
    const nodes = [{ id: 'a' }, { id: 'b' }];
    const edges = [
      { source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'in' },
      { source: 'b', target: 'a', sourceHandle: 'out', targetHandle: 'in' },
    ];

    const { graph, inDegree } = buildDependencyGraph(nodes, edges);
    expect(() => topologicalSort(nodes, graph, inDegree)).toThrow(/Cyclic dependency detected/);
  });
});

describe('getNodeInputs', () => {
  it('collects single input with metadata', () => {
    const nodes = [{ id: 'a' }, { id: 'b' }];
    const edges = [{ source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'in' }];
    const nodeOutputs = {
      a: {
        out: { type: 'text', value: 'hello' },
      },
    };

    const inputs = getNodeInputs(nodes[1], edges, nodes, nodeOutputs);

    expect(inputs.in).toMatchObject({
      type: 'text',
      value: 'hello',
      sourceNode: 'a',
      sourceHandle: 'out',
    });
  });

  it('groups multiple connections into arrays', () => {
    const nodes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const edges = [
      { source: 'a', target: 'c', sourceHandle: 'out', targetHandle: 'in' },
      { source: 'b', target: 'c', sourceHandle: 'out', targetHandle: 'in' },
    ];
    const nodeOutputs = {
      a: { out: { value: 'first' } },
      b: { out: { value: 'second' } },
    };

    const inputs = getNodeInputs(nodes[2], edges, nodes, nodeOutputs);

    expect(inputs.in).toHaveLength(2);
    expect(inputs.in[0].value).toBe('first');
    expect(inputs.in[1].value).toBe('second');
  });

  it('uses default output when handle is missing', () => {
    const nodes = [{ id: 'a' }, { id: 'b' }];
    const edges = [{ source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'in' }];
    const nodeOutputs = {
      a: { default: { value: 'fallback' } },
    };

    const inputs = getNodeInputs(nodes[1], edges, nodes, nodeOutputs);

    expect(inputs.in.value).toBe('fallback');
  });

  it('ignores edges with missing outputs', () => {
    const nodes = [{ id: 'a' }, { id: 'b' }];
    const edges = [{ source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'in' }];

    const inputs = getNodeInputs(nodes[1], edges, nodes, {});
    expect(inputs).toEqual({});
  });
});
