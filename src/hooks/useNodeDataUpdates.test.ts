import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Node } from '@xyflow/react';
import { on } from '../utils/eventBus';
import { useNodeDataUpdates } from './useNodeDataUpdates';

type Handler = (event: { detail: unknown }) => void;

describe('useNodeDataUpdates', () => {
  let nodes: Node[];
  let setNodes: ReturnType<typeof vi.fn>;
  let takeSnapshot: ReturnType<typeof vi.fn>;
  let handler: Handler;

  const mount = () => {
    const takeSnapshotRef = { current: takeSnapshot as unknown as (force?: boolean) => void };
    const hook = renderHook(() =>
      useNodeDataUpdates({ setNodes: setNodes as never, takeSnapshotRef })
    );
    const call = vi.mocked(on).mock.calls.find(([name]) => name === 'nodeDataUpdated');
    handler = call?.[1] as unknown as Handler;
    return hook;
  };

  const send = (detail: unknown) => act(() => handler({ detail }));

  beforeEach(() => {
    vi.mocked(on).mockClear();
    nodes = [
      { id: 'a', type: 'text', position: { x: 0, y: 0 }, data: { prompt: 'old', model: 'm' } },
      { id: 'b', type: 'image', position: { x: 0, y: 0 }, data: { prompt: 'other' } },
    ];
    setNodes = vi.fn((updater) => {
      nodes = typeof updater === 'function' ? updater(nodes) : updater;
    });
    takeSnapshot = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('merges updates into the right node and leaves the others untouched', () => {
    mount();
    const before = nodes;

    send({ nodeId: 'a', updates: { prompt: 'new' } });

    expect(nodes[0].data).toEqual({ prompt: 'new', model: 'm' });
    expect(nodes[1]).toBe(before[1]);
    expect(nodes[0]).not.toBe(before[0]);
  });

  it('keeps the same array when nothing actually changes', () => {
    mount();
    const before = nodes;

    send({ nodeId: 'a', updates: { prompt: 'old' } });
    send({ nodeId: 'missing', updates: { prompt: 'x' } });

    expect(nodes).toBe(before);
  });

  it('ignores malformed events', () => {
    mount();

    send(undefined);
    send({ nodeId: 'a' });
    send({ updates: { prompt: 'x' } });

    expect(setNodes).not.toHaveBeenCalled();
  });

  it('does not record history for runtime updates', () => {
    mount();

    send({ nodeId: 'a', updates: { output: 'result' } });

    expect(takeSnapshot).not.toHaveBeenCalled();
    expect(nodes[0].data.output).toBe('result');
  });

  it('takes one undo snapshot per burst of edits to a node', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    mount();

    send({ nodeId: 'a', updates: { prompt: 'n' }, history: true });
    vi.advanceTimersByTime(200);
    send({ nodeId: 'a', updates: { prompt: 'ne' }, history: true });
    vi.advanceTimersByTime(200);
    send({ nodeId: 'a', updates: { prompt: 'new' }, history: true });

    expect(takeSnapshot).toHaveBeenCalledTimes(1);
    expect(takeSnapshot).toHaveBeenCalledWith(true);

    // A pause starts a new undo step.
    vi.advanceTimersByTime(1500);
    send({ nodeId: 'a', updates: { prompt: 'new!' }, history: true });
    expect(takeSnapshot).toHaveBeenCalledTimes(2);
  });

  it('starts a new undo step when the edit moves to another node', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    mount();

    send({ nodeId: 'a', updates: { prompt: 'x' }, history: true });
    send({ nodeId: 'b', updates: { prompt: 'y' }, history: true });

    expect(takeSnapshot).toHaveBeenCalledTimes(2);
  });

  it('takes the snapshot before applying the change', () => {
    mount();
    const order: string[] = [];
    takeSnapshot.mockImplementation(() => order.push('snapshot'));
    setNodes.mockImplementation(() => order.push('setNodes'));

    send({ nodeId: 'a', updates: { prompt: 'new' }, history: true });

    expect(order).toEqual(['snapshot', 'setNodes']);
  });

  it('stops listening on unmount', () => {
    const off = vi.fn();
    vi.mocked(on).mockReturnValueOnce(off);
    const { unmount } = mount();

    unmount();

    expect(off).toHaveBeenCalled();
  });
});
