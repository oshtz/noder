import { describe, it, expect, vi, beforeEach } from 'vitest';
import { emit } from './eventBus';
import { isNoopDataUpdate, modelBadge, updateNodeData } from './nodeData';

describe('updateNodeData', () => {
  beforeEach(() => {
    vi.mocked(emit).mockClear();
  });

  it('emits one update event for the node', () => {
    updateNodeData('node-1', { prompt: 'hello' });

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('nodeDataUpdated', {
      nodeId: 'node-1',
      updates: { prompt: 'hello' },
      history: false,
    });
  });

  it('marks user edits for undo', () => {
    updateNodeData('node-1', { prompt: 'hello' }, { history: true });

    expect(emit).toHaveBeenCalledWith(
      'nodeDataUpdated',
      expect.objectContaining({ history: true })
    );
  });

  it('does nothing without a node id or without changes', () => {
    updateNodeData('', { prompt: 'hello' });
    updateNodeData('node-1', {});

    expect(emit).not.toHaveBeenCalled();
  });
});

describe('isNoopDataUpdate', () => {
  it('is true when every value is already there', () => {
    expect(isNoopDataUpdate({ a: 1, b: 'x' }, { a: 1 })).toBe(true);
  });

  it('is false when a value differs or is new', () => {
    expect(isNoopDataUpdate({ a: 1 }, { a: 2 })).toBe(false);
    expect(isNoopDataUpdate({ a: 1 }, { b: undefined, c: 1 })).toBe(false);
    expect(isNoopDataUpdate(undefined, { a: 1 })).toBe(false);
  });
});

describe('modelBadge', () => {
  it('shows the model name without its owner', () => {
    expect(modelBadge('black-forest-labs/flux-2-klein-4b')).toBe('flux-2-klein-4b');
    expect(modelBadge('llama3')).toBe('llama3');
  });

  it('is empty for no model', () => {
    expect(modelBadge('')).toBeUndefined();
    expect(modelBadge(null)).toBeUndefined();
  });
});
