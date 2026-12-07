import { describe, expect, it } from 'vitest';
import { hashRequest, hashString, stableStringify } from './hash';

describe('stableStringify', () => {
  it('serializes primitives like JSON.stringify', () => {
    expect(stableStringify('a "quoted" string')).toBe('"a \\"quoted\\" string"');
    expect(stableStringify(42)).toBe('42');
    expect(stableStringify(true)).toBe('true');
    expect(stableStringify(null)).toBe('null');
  });

  it('serializes undefined and non-JSON values as null', () => {
    expect(stableStringify(undefined)).toBe('null');
    expect(stableStringify(NaN)).toBe('null');
    expect(stableStringify(() => 1)).toBe('null');
  });

  it('sorts object keys so key order does not matter', () => {
    const a = stableStringify({ b: 1, a: 2, c: { z: 1, y: 2 } });
    const b = stableStringify({ c: { y: 2, z: 1 }, a: 2, b: 1 });

    expect(a).toBe('{"a":2,"b":1,"c":{"y":2,"z":1}}');
    expect(b).toBe(a);
  });

  it('keeps array order', () => {
    expect(stableStringify([3, 1, 2])).toBe('[3,1,2]');
    expect(stableStringify(['a', 'b'])).not.toBe(stableStringify(['b', 'a']));
  });

  it('drops undefined and function properties', () => {
    expect(stableStringify({ a: 1, b: undefined, c: () => 1 })).toBe('{"a":1}');
    expect(stableStringify({ a: 1, b: undefined })).toBe(stableStringify({ a: 1 }));
  });

  it('keeps null properties and undefined array slots (as null)', () => {
    expect(stableStringify({ a: null })).toBe('{"a":null}');
    expect(stableStringify([1, undefined, 2])).toBe('[1,null,2]');
  });

  it('handles nested arrays of objects', () => {
    expect(
      stableStringify({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })
    ).toBe('{"messages":[{"content":[{"text":"hi","type":"text"}],"role":"user"}]}');
  });

  it('escapes keys', () => {
    expect(stableStringify({ 'a"b': 1 })).toBe('{"a\\"b":1}');
  });
});

describe('hashString', () => {
  it('returns 16 lowercase hex characters', () => {
    expect(hashString('hello world')).toMatch(/^[0-9a-f]{16}$/);
    expect(hashString('')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('returns the two lane seeds for an empty string', () => {
    expect(hashString('')).toBe('811c9dc501000193');
  });

  it('uses 32-bit FNV-1a for the first lane', () => {
    // Published FNV-1a 32-bit test vectors.
    expect(hashString('a').slice(0, 8)).toBe('e40c292c');
    expect(hashString('foobar').slice(0, 8)).toBe('bf9cf968');
  });

  it('is deterministic', () => {
    expect(hashString('same input')).toBe(hashString('same input'));
  });

  it('changes when the input changes', () => {
    expect(hashString('prompt a')).not.toBe(hashString('prompt b'));
    expect(hashString('ab')).not.toBe(hashString('ba'));
  });
});

describe('hashRequest', () => {
  it('prefixes the hash with the serialized length in base 36', () => {
    const serialized = stableStringify({ a: 1 });
    expect(serialized).toHaveLength(7);
    expect(hashRequest({ a: 1 })).toBe(`7-${hashString(serialized)}`);

    const long = { prompt: 'x'.repeat(100) };
    expect(hashRequest(long).split('-')[0]).toBe(stableStringify(long).length.toString(36));
  });

  it('has the shape <base36 length>-<16 hex>', () => {
    expect(hashRequest({ mode: 'chat', model: 'openai/gpt-4o-mini' })).toMatch(
      /^[0-9a-z]+-[0-9a-f]{16}$/
    );
  });

  it('gives equal requests the same key regardless of key order', () => {
    const a = hashRequest({
      mode: 'prediction',
      provider: 'replicate',
      model: 'owner/model',
      input: { prompt: 'a cat', width: 512 },
    });
    const b = hashRequest({
      input: { width: 512, prompt: 'a cat' },
      model: 'owner/model',
      provider: 'replicate',
      mode: 'prediction',
    });

    expect(a).toBe(b);
  });

  it('ignores undefined fields', () => {
    expect(hashRequest({ model: 'm', seed: undefined })).toBe(hashRequest({ model: 'm' }));
  });

  it('gives a different key when any part of the request changes', () => {
    const base = { provider: 'replicate', model: 'owner/model', input: { prompt: 'a cat' } };

    expect(hashRequest({ ...base, input: { prompt: 'a dog' } })).not.toBe(hashRequest(base));
    expect(hashRequest({ ...base, model: 'owner/other' })).not.toBe(hashRequest(base));
    expect(hashRequest({ ...base, provider: 'fal' })).not.toBe(hashRequest(base));
    expect(hashRequest({ ...base, input: { prompt: 'a cat', seed: 1 } })).not.toBe(
      hashRequest(base)
    );
  });

  it('distinguishes array order', () => {
    expect(hashRequest({ images: ['a', 'b'] })).not.toBe(hashRequest({ images: ['b', 'a'] }));
  });

  it('accepts non-object values', () => {
    expect(hashRequest(undefined)).toBe(`4-${hashString('null')}`);
    expect(hashRequest('text')).toBe(`6-${hashString('"text"')}`);
  });
});
