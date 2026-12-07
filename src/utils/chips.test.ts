import { describe, it, expect } from 'vitest';
import { getEffectiveChipId, replaceChipPlaceholders } from './chips';

describe('getEffectiveChipId', () => {
  it('uses the chip id when one is set', () => {
    expect(getEffectiveChipId('chip-1700000000000', 'STYLE')).toBe('STYLE');
  });

  it('derives an id from the node id otherwise', () => {
    expect(getEffectiveChipId('chip-1700000000000', '')).toBe('CHIP1700');
    expect(getEffectiveChipId('chip-1700000000000', undefined)).toBe('CHIP1700');
    expect(getEffectiveChipId('a_b', null)).toBe('AB');
  });
});

describe('replaceChipPlaceholders', () => {
  it('replaces every occurrence, ignoring case', () => {
    expect(replaceChipPlaceholders('__STYLE__ portrait, __style__ light', { STYLE: 'noir' })).toBe(
      'noir portrait, noir light'
    );
  });

  it('leaves unknown placeholders alone', () => {
    expect(replaceChipPlaceholders('a __MOOD__ scene', { STYLE: 'noir' })).toBe('a __MOOD__ scene');
  });

  it('returns the prompt unchanged when there are no chips', () => {
    expect(replaceChipPlaceholders('a __STYLE__ scene', {})).toBe('a __STYLE__ scene');
    expect(replaceChipPlaceholders('', { STYLE: 'noir' })).toBe('');
  });

  it('inserts chip text literally', () => {
    // `$&` and `$1` are replacement patterns for String.replace; chip text is not a pattern.
    expect(replaceChipPlaceholders('cost: __PRICE__', { PRICE: '$& $1 $$' })).toBe(
      'cost: $& $1 $$'
    );
  });

  it('treats special characters in a chip id as plain text', () => {
    expect(replaceChipPlaceholders('__A.B__ and __AxB__', { 'A.B': 'dot' })).toBe(
      'dot and __AxB__'
    );
  });
});
