import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { Node } from '@xyflow/react';
import { useWorkflowRunner } from './useWorkflowRunner';
import { clearSalvagedItems, previewWorkflow } from '../utils/workflowExecutor';
import { readVariation } from '../engine/variation';
import { getBatchOutputs, saveOutput, type OutputInput } from '../utils/database';

vi.mock('../utils/database', () => ({ saveOutput: vi.fn(), getBatchOutputs: vi.fn() }));

it.each(['restart', 'retry'])(
  'recovers an interrupted selection on %s without regenerating the other shots',
  async (mode) => {
    const rows: OutputInput[] = [];
    vi.mocked(saveOutput).mockImplementation(async (row) => rows.push(row));
    vi.mocked(getBatchOutputs).mockImplementation(async (batchId, nodeId) =>
      rows
        .filter((row) => row.nodeId === nodeId && row.batchId === batchId)
        .map((row, i) => ({
          id: i,
          type: row.type,
          value: row.value,
          original_url: row.originalUrl,
          item_key: row.itemKey,
          timestamp: row.timestamp,
          model: row.model,
          prompt: row.prompt,
          node_id: nodeId,
          workflow_id: null,
          created_at: '',
        }))
    );
    let phase = 'first';
    const paid: string[] = [];
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command !== 'llm_chat_completion') throw new Error(command);
      const prompt = (args as { request: { messages: [{ content: string }] } }).request.messages[0]
        .content;
      paid.push(prompt);
      if (phase === 'second' && prompt === 'B') throw new Error('Interrupted');
      return { text: phase + prompt };
    });
    let nodes: Node[] = [
      { id: 'list', type: 'list', position: { x: 0, y: 0 }, data: { items: 'A\nB\nC\nD' } },
      {
        id: 'shots',
        type: 'text',
        position: { x: 200, y: 0 },
        data: { model: 'ollama/test', provider: 'ollama', temperature: 0.4 },
      },
    ];
    const executionStateRef = { current: { nodeOutputs: {}, failedNodeIds: [], scopeNodeIds: [] } };
    const planned: number[] = [];
    const run = async (indices?: number[], retry = false) => {
      const hook = renderHook(() =>
        useWorkflowRunner({
          reviewRun: async (scope) => {
            const preview = await previewWorkflow(scope);
            expect(preview.errors).toEqual([]);
            planned.push(preview.rows[0].generate);
            return true;
          },
          nodes,
          edges: [
            {
              id: 'edge',
              source: 'list',
              target: 'shots',
              sourceHandle: 'out',
              targetHandle: 'in',
            },
          ],
          setNodes: (update) => {
            nodes = typeof update === 'function' ? update(nodes) : update;
          },
          setEdges: vi.fn(),
          setValidationErrors: vi.fn(),
          setWorkflowOutputs: vi.fn(),
          executionStateRef,
          isProcessing: false,
          nodeTimingsRef: { current: {} },
          setIsProcessing: vi.fn(),
          setCurrentWorkflowId: vi.fn(),
          setFailedNodes: vi.fn(),
          setShowErrorRecovery: vi.fn(),
          activeWorkflow: null,
          workflowMetadata: null,
          appendWorkflowHistory: vi.fn(),
        })
      );
      await act(async () => {
        await hook.result.current.runWorkflow(
          indices
            ? { targetNodeIds: ['shots'], itemIndices: indices }
            : retry
              ? { resume: true, retryFailed: true }
              : {}
        );
      });
      hook.unmount();
      nodes = JSON.parse(JSON.stringify(nodes));
      clearSalvagedItems();
    };
    await run();
    expect(rows).toHaveLength(4);
    expect(readVariation(rows.find((row) => row.prompt === 'B')?.recipe ?? '')?.data).toMatchObject(
      {
        prompt: 'B',
        temperature: 0.4,
      }
    );
    phase = 'second';
    await run([1, 3]);
    expect(rows).toHaveLength(5);
    expect(nodes[1].data.pendingBatch).toBeDefined();
    phase = 'restart';
    paid.length = 0;
    await run(undefined, mode === 'retry');
    expect(paid).toEqual(['B']);
    expect(nodes[1].data.outputs).toEqual(['firstA', 'restartB', 'firstC', 'secondD']);
    expect(nodes[1].data.pendingBatch).toBeUndefined();
    await run();
    expect(paid).toEqual(['B']);
    expect(rows).toHaveLength(6);
    expect(planned).toEqual([4, 2, 1, 0]);
  }
);
