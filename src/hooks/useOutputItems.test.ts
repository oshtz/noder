import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { emit } from '../utils/eventBus';
import { findLocalCopies } from '../utils/database';
import { getOutputFiles, useOutputItems } from './useOutputItems';

vi.mock('../utils/database', () => ({ findLocalCopies: vi.fn() }));

const updates = (): Array<Record<string, unknown>> =>
  vi
    .mocked(emit)
    .mock.calls.filter(([name]) => name === 'nodeDataUpdated')
    .map(([, detail]) => detail as Record<string, unknown>);

const mount = (data: Record<string, unknown>) =>
  renderHook((props: { data: Record<string, unknown> }) => useOutputItems('node-1', props.data), {
    initialProps: { data },
  });

beforeEach(() => {
  vi.mocked(emit).mockClear();
  vi.mocked(findLocalCopies).mockReset();
  vi.mocked(findLocalCopies).mockResolvedValue({});
});

describe('useOutputItems', () => {
  describe('a node without several results', () => {
    it('has no items and no active value before the node ran', () => {
      const { result } = mount({ output: null });

      expect(result.current.items).toEqual([]);
      expect(result.current.isList).toBe(false);
      expect(result.current.activeIndex).toBe(0);
      expect(result.current.activeValue).toBeNull();
    });

    it('treats a single output as one item', () => {
      const { result } = mount({ output: 'https://cdn/a.png' });

      expect(result.current.items).toEqual(['https://cdn/a.png']);
      expect(result.current.activeIndex).toBe(0);
      expect(result.current.activeValue).toBe('https://cdn/a.png');
    });

    it('falls back to the single output when `outputs` holds nothing usable', () => {
      const { result } = mount({ output: 'kept', outputs: ['', null, 3] });

      expect(result.current.items).toEqual(['kept']);
      expect(result.current.activeValue).toBe('kept');
    });

    it('picking does nothing when there is nothing to pick', () => {
      const { result } = mount({ output: null });

      act(() => result.current.pick(0));

      expect(updates()).toEqual([]);
      expect(result.current.activeIndex).toBe(0);
    });
  });

  describe('variants of one request', () => {
    const outputs = ['a.png', 'b.png', 'c.png'];

    it('shows the first result until the user picks one', () => {
      const { result } = mount({ output: 'a.png', outputs });

      expect(result.current.items).toEqual(outputs);
      expect(result.current.isList).toBe(false);
      expect(result.current.activeIndex).toBe(0);
      expect(result.current.activeValue).toBe('a.png');
    });

    it('shows the result stored as selected', () => {
      const { result } = mount({ output: 'c.png', outputs, selectedOutputIndex: 2 });

      expect(result.current.activeIndex).toBe(2);
      expect(result.current.activeValue).toBe('c.png');
    });

    it.each([
      ['past the end', 3],
      ['negative', -1],
      ['a fraction', 1.5],
      ['a string', '1'],
      ['null', null],
    ])('falls back to the first result when the stored index is %s', (_label, index) => {
      const { result } = mount({ output: 'a.png', outputs, selectedOutputIndex: index });

      expect(result.current.activeIndex).toBe(0);
      expect(result.current.activeValue).toBe('a.png');
    });

    it('picking a result stores its index and makes it the node output, as an undo step', () => {
      const { result } = mount({ output: 'a.png', outputs });

      act(() => result.current.pick(1));

      expect(updates()).toEqual([
        {
          nodeId: 'node-1',
          updates: { selectedOutputIndex: 1, output: 'b.png' },
          history: true,
        },
      ]);
    });

    it('follows the selection once app state has it', () => {
      const { result, rerender } = mount({ output: 'a.png', outputs });

      act(() => result.current.pick(2));
      // The hook keeps no copy: nothing changes until the data does.
      expect(result.current.activeIndex).toBe(0);

      rerender({ data: { output: 'c.png', outputs, selectedOutputIndex: 2 } });
      expect(result.current.activeIndex).toBe(2);
      expect(result.current.activeValue).toBe('c.png');
    });

    it.each([-1, 3, 99])('ignores a pick outside the results (%s)', (index) => {
      const { result } = mount({ output: 'a.png', outputs });

      act(() => result.current.pick(index));

      expect(updates()).toEqual([]);
    });

    it('counts only usable results, so the picked index matches what is shown', () => {
      const { result } = mount({ output: 'a.png', outputs: ['a.png', '', 'c.png'] });
      expect(result.current.items).toEqual(['a.png', 'c.png']);

      act(() => result.current.pick(1));

      expect(updates()).toEqual([
        {
          nodeId: 'node-1',
          updates: { selectedOutputIndex: 1, output: 'c.png' },
          history: true,
        },
      ]);
    });
  });

  describe('a list (one result per item)', () => {
    const outputs = ['one.mp4', 'two.mp4', 'three.mp4'];
    const listData = { output: 'one.mp4', outputs, outputIsList: true };

    it('starts on the first item', () => {
      const { result } = mount(listData);

      expect(result.current.isList).toBe(true);
      expect(result.current.items).toEqual(outputs);
      expect(result.current.activeIndex).toBe(0);
      expect(result.current.activeValue).toBe('one.mp4');
    });

    it('picking an item only changes which one is in view: node data is not touched', () => {
      const { result } = mount(listData);

      act(() => result.current.pick(2));

      expect(result.current.activeIndex).toBe(2);
      expect(result.current.activeValue).toBe('three.mp4');
      expect(updates()).toEqual([]);
    });

    it('ignores a stored variant selection', () => {
      const { result } = mount({ ...listData, selectedOutputIndex: 2 });

      expect(result.current.activeIndex).toBe(0);
      expect(result.current.activeValue).toBe('one.mp4');
    });

    it('ignores a pick outside the list', () => {
      const { result } = mount(listData);

      act(() => result.current.pick(1));
      act(() => result.current.pick(3));
      act(() => result.current.pick(-1));

      expect(result.current.activeIndex).toBe(1);
    });

    it('stays inside the list when a new run returns fewer items', () => {
      const { result, rerender } = mount(listData);
      act(() => result.current.pick(2));

      rerender({ data: { output: 'x.mp4', outputs: ['x.mp4', 'y.mp4'], outputIsList: true } });

      expect(result.current.activeIndex).toBe(1);
      expect(result.current.activeValue).toBe('y.mp4');
    });

    it('has no active value when the list was cleared', () => {
      const { result, rerender } = mount(listData);
      act(() => result.current.pick(2));

      rerender({ data: { output: null, outputs: [], outputIsList: true } });

      expect(result.current.items).toEqual([]);
      expect(result.current.activeIndex).toBe(0);
      expect(result.current.activeValue).toBeNull();
    });

    it('only `outputIsList: true` makes a list', () => {
      const { result } = mount({ output: 'one.mp4', outputs, outputIsList: 'true' });

      expect(result.current.isList).toBe(false);
    });
  });

  describe('saved copies (provider URLs expire)', () => {
    const urls = ['https://replicate.delivery/a.mp4', 'https://replicate.delivery/b.mp4'];

    it('shows each result from its saved copy when the node knows it', () => {
      const { result } = mount({
        output: urls[0],
        outputs: urls,
        outputFiles: { [urls[1] as string]: '/dl/b.mp4' },
        selectedOutputIndex: 1,
      });

      expect(result.current.items).toEqual(urls);
      expect(result.current.sources).toEqual([urls[0], '/dl/b.mp4']);
      // What flows on is still the result itself.
      expect(result.current.activeValue).toBe(urls[1]);
      expect(result.current.activeSource).toBe('/dl/b.mp4');
    });

    it('asks the gallery for the copies it does not know, and remembers them', async () => {
      vi.mocked(findLocalCopies).mockResolvedValue({ [urls[0] as string]: '/dl/a.mp4' });
      const { result } = mount({
        output: urls[0],
        outputs: [...urls, '/out/local.mp4'],
        outputFiles: { [urls[1] as string]: '/dl/b.mp4' },
      });

      await vi.waitFor(() => expect(updates()).toHaveLength(1));
      expect(findLocalCopies).toHaveBeenCalledTimes(1);
      // Only remote results the node has no copy of.
      expect(findLocalCopies).toHaveBeenCalledWith([urls[0]]);
      expect(updates()[0]).toEqual({
        nodeId: 'node-1',
        updates: {
          outputFiles: { [urls[1] as string]: '/dl/b.mp4', [urls[0] as string]: '/dl/a.mp4' },
        },
        history: false,
      });
      expect(result.current.sources[2]).toBe('/out/local.mp4');
    });

    it('changes nothing when the gallery has no copy', async () => {
      mount({ output: urls[0] });

      await vi.waitFor(() => expect(findLocalCopies).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      expect(updates()).toEqual([]);
    });

    it('does not ask when every result is known or on this machine', () => {
      mount({ output: '/out/clip.mp4' });
      mount({ output: urls[0], outputFiles: { [urls[0] as string]: '/dl/a.mp4' } });
      mount({ output: 'plain text result' });

      expect(findLocalCopies).not.toHaveBeenCalled();
    });

    it('a failed lookup leaves the results as they are', async () => {
      vi.mocked(findLocalCopies).mockRejectedValue(new Error('database locked'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { result } = mount({ output: urls[0] });

      await vi.waitFor(() => expect(findLocalCopies).toHaveBeenCalled());
      expect(updates()).toEqual([]);
      expect(result.current.activeSource).toBe(urls[0]);
      vi.mocked(console.warn).mockRestore();
    });

    it('reads only text paths from stored copies', () => {
      expect(getOutputFiles({ outputFiles: { a: '/dl/a', b: 3, c: '' } })).toEqual({ a: '/dl/a' });
      expect(getOutputFiles({ outputFiles: ['x'] })).toEqual({});
      expect(getOutputFiles({})).toEqual({});
    });
  });
});
