import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { emit } from '../utils/eventBus';
import { getNodeSchema, type NodeSchemaDefinition } from '../nodes/nodeSchemas';
import { deriveFormState, pickSettings, useNodeForm } from './useNodeForm';

const textDefinition = getNodeSchema('text') as NodeSchemaDefinition;

const updates = (): Array<Record<string, unknown>> =>
  vi
    .mocked(emit)
    .mock.calls.filter(([name]) => name === 'nodeDataUpdated')
    .map(([, detail]) => detail as Record<string, unknown>);

describe('deriveFormState', () => {
  it('overlays node data on the schema defaults', () => {
    const form = deriveFormState<Record<string, unknown>>(textDefinition, {
      prompt: 'hello',
      model: 'openai/gpt-4o-mini',
    });

    expect(form.prompt).toBe('hello');
    expect(form.model).toBe('openai/gpt-4o-mini');
    expect(form.temperature).toBe(textDefinition.defaults.temperature);
  });

  it('falls back to defaults for missing and null values', () => {
    const form = deriveFormState<Record<string, unknown>>(textDefinition, { model: null });

    expect(form.model).toBe(textDefinition.defaults.model);
  });

  it('keeps a value that fails validation instead of resetting the form', () => {
    const form = deriveFormState<Record<string, unknown>>(textDefinition, {
      prompt: 'keep me',
      temperature: 'not-a-number',
    });

    expect(form.prompt).toBe('keep me');
    expect(form.temperature).toBe('not-a-number');
  });
});

describe('pickSettings', () => {
  it('drops run results, callbacks and identity fields', () => {
    expect(
      pickSettings({
        model: 'm',
        prompt: 'p',
        output: 'result',
        outputKey: 'abc',
        isProcessing: true,
        error: 'x',
        title: 'Text',
        customTitle: 'Mine',
        provider: 'openrouter',
        handles: [],
        onRemove: () => {},
      })
    ).toEqual({ model: 'm', prompt: 'p' });
  });
});

describe('useNodeForm', () => {
  beforeEach(() => {
    vi.mocked(emit).mockClear();
  });

  const mount = (data: Record<string, unknown>) =>
    renderHook(
      (props: { data: Record<string, unknown> }) =>
        useNodeForm<Record<string, unknown>>('node-1', textDefinition, props.data),
      { initialProps: { data } }
    );

  it('reflects new node data without keeping a copy', () => {
    const { result, rerender } = mount({ prompt: 'one' });
    expect(result.current.formState.prompt).toBe('one');

    rerender({ data: { prompt: 'two' } });

    expect(result.current.formState.prompt).toBe('two');
  });

  it('writes a field edit to the node as an undoable change', () => {
    const { result } = mount({ prompt: '' });

    act(() => result.current.setField('prompt', 'hello'));

    expect(updates()).toEqual([{ nodeId: 'node-1', updates: { prompt: 'hello' }, history: true }]);
  });

  it('writes only what changed when a whole form is applied', () => {
    const { result } = mount({ prompt: 'same', systemPrompt: 'old' });

    act(() => result.current.applyForm({ ...result.current.formState, systemPrompt: 'new' }));

    expect(updates()).toEqual([
      { nodeId: 'node-1', updates: { systemPrompt: 'new' }, history: true },
    ]);
  });

  it('sends nothing when the applied form is unchanged', () => {
    const { result } = mount({ prompt: 'same' });

    act(() => result.current.applyForm({ ...result.current.formState }));

    expect(updates()).toEqual([]);
  });

  it('never writes run results or callbacks from an applied form', () => {
    const { result } = mount({ prompt: 'p' });

    act(() =>
      result.current.applyForm({
        prompt: 'p',
        output: 'pasted output',
        isProcessing: true,
        onRemove: () => {},
      })
    );

    expect(updates()).toEqual([]);
  });

  it('updates the badge and forgets the provider when the model changes', () => {
    const { result } = mount({ model: 'openai/gpt-4o-mini', provider: 'openrouter' });

    act(() => result.current.setField('model', 'anthropic/claude-sonnet-4.5'));

    expect(updates()[0].updates).toEqual({
      model: 'anthropic/claude-sonnet-4.5',
      metadata: 'claude-sonnet-4.5',
      provider: null,
    });
  });
});
