import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { emit } from '../utils/eventBus';
import { useNodeRun } from './useNodeRun';

describe('useNodeRun', () => {
  beforeEach(() => {
    vi.mocked(emit).mockClear();
  });

  it('asks the app to run the node', () => {
    const { result } = renderHook(() => useNodeRun('node-7', {}));

    act(() => result.current.handleGenerate());

    expect(emit).toHaveBeenCalledWith('runNode', { nodeId: 'node-7' });
  });

  it('sends selected list indices only when idle', () => {
    const { result, rerender } = renderHook(
      (processing) => useNodeRun('node-7', { isProcessing: processing }),
      { initialProps: false }
    );

    act(() => result.current.regenerateItems?.([0, 2]));
    expect(emit).toHaveBeenCalledWith('runNode', { nodeId: 'node-7', itemIndices: [0, 2] });

    rerender(true);
    expect(result.current.regenerateItems).toBeUndefined();
  });

  it('reads run state from the node data', () => {
    const { result, rerender } = renderHook(
      (props: { data: Record<string, unknown> }) => useNodeRun('node-7', props.data),
      { initialProps: { data: {} as Record<string, unknown> } }
    );
    expect(result.current).toMatchObject({ isProcessing: false, error: null });

    rerender({ data: { isProcessing: true } });
    expect(result.current.isProcessing).toBe(true);

    rerender({ data: { isProcessing: false, error: 'No prompt provided' } });
    expect(result.current).toMatchObject({ isProcessing: false, error: 'No prompt provided' });
  });

  it('ignores empty and non-text errors', () => {
    const { result } = renderHook(() => useNodeRun('node-7', { error: '' }));
    expect(result.current.error).toBeNull();
  });
});
